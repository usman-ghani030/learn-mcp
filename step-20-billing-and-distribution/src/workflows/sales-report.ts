import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import {
  CANCEL_REPORT_SQL,
  COMPLETE_REPORT_SQL,
  FAIL_REPORT_SQL,
  PUBLISH_REPORT_SQL,
  READ_SPAN_ORDERS_PAGE_SQL,
  REFUSE_REPORT_SQL,
  SAVE_REPORT_DRAFT_SQL,
  UPDATE_REPORT_PROGRESS_SQL,
  aggregateSalesReport,
  initReportRecord,
  type ReportOrderLine,
  type SalesReportSummary,
} from "../db/reports.js";
import { verifySubscriptionActiveAtRuntime } from "../billing/guard.js";
import { resolveConsumerAuthority } from "../queues/order-import-consumer.js";
import { withSpan } from "../observability/telemetry.js";
import type { TenantContext, TenantEnvelope } from "../tenant/context.js";
import {
  routeForTenant,
  type TenantDbEnv,
  type TenantRouterRunner,
} from "../tenant/router.js";

export const REPORT_APPROVAL_EVENT_TYPE = "manager-approval";
export const LARGE_REPORT_CONFIRM_EVENT_TYPE = "large-report-confirm";
export const REPORT_PAGE_SIZE = 50;
export const REPORT_APPROVAL_TIMEOUT = "7 days";
export const LARGE_REPORT_CONFIRM_TIMEOUT = "24 hours";

export interface SalesReportParams {
  runId: string;
  year: number;
  months?: number;
  requireApproval?: boolean;
}

export interface ManagerApprovalPayload {
  approverUserId: string;
  approvedAt: string;
}

export interface LargeReportConfirmPayload {
  confirmed: boolean;
  responderUserId: string;
  responderOrgId: string;
}

const STEP_RETRY_CONFIG: WorkflowStepConfig = {
  retries: {
    limit: 3,
    delay: "5 seconds",
    backoff: "exponential",
  },
};

function buildWorkflowTenantContext(
  route: NonNullable<Awaited<ReturnType<typeof resolveConsumerAuthority>>>,
  envelope: Pick<TenantEnvelope<unknown>, "userId" | "requestId">,
): TenantContext {
  return {
    orgId: route.orgId,
    orgName: route.orgName,
    userId: envelope.userId,
    userName: route.userName,
    email: route.userEmail,
    role: route.memberRole ?? "revoked",
    tier: route.tier,
    databaseBinding: route.databaseBinding,
    requestId: envelope.requestId,
  };
}

/**
 * Verifies live D1 membership and exact identity (`orgId` + `userId`) when a
 * task waiting in `input_required` receives a confirmation or cancellation via
 * `tasks/update`. If the user was removed while waiting, cancels the run and
 * terminates the Workflow instance immediately.
 */
export async function authorizeTaskInputResponse(
  env: Env,
  envelope: Pick<TenantEnvelope<SalesReportParams>, "orgId" | "userId" | "requestId" | "payload">,
  caller: Pick<TenantContext, "orgId" | "userId">,
  confirmed: boolean,
  runTenant?: TenantRouterRunner,
): Promise<{ status: "resumed" | "cancelled"; reason: string }> {
  if (caller.orgId !== envelope.orgId || caller.userId !== envelope.userId) {
    throw new Error(
      "Task confirmation rejected: caller does not match the task owner.",
    );
  }

  const authority = await resolveConsumerAuthority(
    env.AUTH_DB,
    envelope.orgId,
    envelope.userId,
  );
  if (!authority) {
    throw new Error(`Organization ${envelope.orgId} no longer exists in D1.`);
  }

  const ctx = buildWorkflowTenantContext(authority, envelope);

  if (!authority.memberRole) {
    const reason = `Cancelled: user ${envelope.userId} was removed from ${authority.orgName} while task awaited confirmation.`;
    await routeForTenant(
      ctx,
      env as unknown as TenantDbEnv,
      (db) => db.query(CANCEL_REPORT_SQL, [ctx.orgId, envelope.payload.runId, reason]),
      runTenant,
    );
    if (env.SALES_REPORT_WORKFLOW) {
      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(envelope.payload.runId);
        await instance.terminate();
      } catch {
        // Ignore if already terminated or in mock environments.
      }
    }
    return { status: "cancelled", reason };
  }

  if (!confirmed) {
    const reason = "Cancelled by user at large-report confirmation prompt.";
    await routeForTenant(
      ctx,
      env as unknown as TenantDbEnv,
      (db) => db.query(CANCEL_REPORT_SQL, [ctx.orgId, envelope.payload.runId, reason]),
      runTenant,
    );
    if (env.SALES_REPORT_WORKFLOW) {
      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(envelope.payload.runId);
        await instance.sendEvent({
          type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
          payload: {
            confirmed: false,
            responderUserId: caller.userId,
            responderOrgId: caller.orgId,
          },
        });
      } catch {
        // Ignore sendEvent failure on mock handles.
      }
    }
    return { status: "cancelled", reason };
  }

  await routeForTenant(
    ctx,
    env as unknown as TenantDbEnv,
    (db) =>
      db.query(UPDATE_REPORT_PROGRESS_SQL, [
        ctx.orgId,
        envelope.payload.runId,
        "running",
        "read-sales-pages",
        30,
      ]),
    runTenant,
  );

  if (env.SALES_REPORT_WORKFLOW) {
    const instance = await env.SALES_REPORT_WORKFLOW.get(envelope.payload.runId);
    await instance.sendEvent({
      type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
      payload: {
        confirmed: true,
        responderUserId: caller.userId,
        responderOrgId: caller.orgId,
      },
    });
  }
  return { status: "resumed", reason: "Large report scope confirmed; scanning orders." };
}

/**
 * Re-checks live D1 authority right before publishing an approval-gated report.
 */
export async function authorizeAndPublishReport(
  env: Env,
  envelope: TenantEnvelope<SalesReportParams>,
  approverUserId: string,
  runTenant?: TenantRouterRunner,
): Promise<{ status: "published" | "refused"; refusalReason?: string }> {
  const [approverAuthority, starterAuthority] = await Promise.all([
    resolveConsumerAuthority(env.AUTH_DB, envelope.orgId, approverUserId),
    resolveConsumerAuthority(env.AUTH_DB, envelope.orgId, envelope.userId),
  ]);

  if (!approverAuthority) {
    throw new Error(`Organization ${envelope.orgId} no longer exists in D1.`);
  }

  const approverRole = approverAuthority.memberRole?.toLowerCase() ?? "";
  const isApproverAdmin = approverRole === "admin" || approverRole === "owner";
  const isStarterMember = Boolean(starterAuthority?.memberRole);

  let refusalReason: string | null = null;
  if (!isApproverAdmin) {
    refusalReason = approverAuthority.memberRole
      ? `Refused: approver ${approverUserId} was demoted to '${approverAuthority.memberRole}' before publish (admin or owner required).`
      : `Refused: approver ${approverUserId} is no longer a member of ${approverAuthority.orgName}.`;
  } else if (!isStarterMember) {
    refusalReason = `Refused: report starter ${envelope.userId} is no longer an active member of ${approverAuthority.orgName}.`;
  }

  const ctx = buildWorkflowTenantContext(approverAuthority, envelope);

  if (!refusalReason) {
    const billingCheck = await verifySubscriptionActiveAtRuntime(
      env,
      ctx,
      runTenant,
    );
    if (!billingCheck.active) {
      refusalReason = `Refused: company subscription is '${billingCheck.status}' on plan '${billingCheck.planId}'.`;
    }
  }

  if (refusalReason) {
    await routeForTenant(
      ctx,
      env as unknown as TenantDbEnv,
      (db) => db.query(REFUSE_REPORT_SQL, [ctx.orgId, envelope.payload.runId, refusalReason]),
      runTenant,
    );
    return { status: "refused", refusalReason };
  }

  await routeForTenant(
    ctx,
    env as unknown as TenantDbEnv,
    (db) => db.query(PUBLISH_REPORT_SQL, [ctx.orgId, envelope.payload.runId, approverUserId]),
    runTenant,
  );
  return { status: "published" };
}

/**
 * Durable Cloudflare Workflow backing both MCP Tasks (`generate_sales_report`)
 * and Step 13 fallback tools (`start_sales_report`, `approve_report`).
 */
export class GenerateSalesReportWorkflow extends WorkflowEntrypoint<
  Env,
  TenantEnvelope<SalesReportParams>
> {
  async run(
    event: WorkflowEvent<TenantEnvelope<SalesReportParams>>,
    step: WorkflowStep,
  ) {
    const envelope = event.payload;
    const { runId, year, requireApproval = false } = envelope.payload;
    const months = Math.max(1, Math.min(60, envelope.payload.months ?? 12));

    return await withSpan(
      "workflow.sales_report",
      "workflow",
      {
        orgId: envelope.orgId,
        userId: envelope.userId,
        traceId: envelope.requestId,
        attributes: { runId, year, months },
      },
      async () => {
        await step.do("init-report", STEP_RETRY_CONFIG, async () => {
      const authority = await resolveConsumerAuthority(
        this.env.AUTH_DB,
        envelope.orgId,
        envelope.userId,
      );
      if (!authority || !authority.memberRole) {
        throw new Error(
          `Starter ${envelope.userId} is not an active member of ${envelope.orgId}.`,
        );
      }
      const ctx = buildWorkflowTenantContext(authority, envelope);
      const billingCheck = await verifySubscriptionActiveAtRuntime(
        this.env,
        ctx,
      );
      if (!billingCheck.active) {
        throw new Error(
          `Subscription inactive (${billingCheck.status}) for ${envelope.orgId}.`,
        );
      }
      await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
        initReportRecord(
          db,
          ctx.orgId,
          ctx.userId,
          runId,
          year,
          months,
          10,
          months > 12 ? "await-large-report-confirm" : "read-sales-pages",
        ),
      );
      return { ok: true };
    });

    // Prompt 4: Reports spanning more than 12 months move to `input_required`
    // and pause for `tasks/update` (or fallback confirm tool) via `step.waitForEvent`.
    if (months > 12) {
      await step.do("mark-input-required", STEP_RETRY_CONFIG, async () => {
        const authority = await resolveConsumerAuthority(
          this.env.AUTH_DB,
          envelope.orgId,
          envelope.userId,
        );
        if (!authority) return;
        const ctx = buildWorkflowTenantContext(authority, envelope);
        await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
          db.query(UPDATE_REPORT_PROGRESS_SQL, [
            ctx.orgId,
            runId,
            "input_required",
            "await-large-report-confirm",
            20,
          ]),
        );
      });

      const confirmEvent = await step.waitForEvent<LargeReportConfirmPayload>(
        "wait-for-large-report-confirm",
        {
          type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
          timeout: LARGE_REPORT_CONFIRM_TIMEOUT,
        },
      );

      const confirmCheck = await step.do<{
        proceed: boolean;
        reason?: string;
      }>("verify-confirm-authority", STEP_RETRY_CONFIG, async () => {
        const authority = await resolveConsumerAuthority(
          this.env.AUTH_DB,
          envelope.orgId,
          envelope.userId,
        );
        if (!authority) {
          return { proceed: false, reason: "Organization no longer exists." };
        }
        const ctx = buildWorkflowTenantContext(authority, envelope);

        if (
          !authority.memberRole ||
          confirmEvent.payload.responderOrgId !== envelope.orgId ||
          confirmEvent.payload.responderUserId !== envelope.userId
        ) {
          const reason = !authority.memberRole
            ? `Cancelled: user ${envelope.userId} lost membership while task awaited confirmation.`
            : "Cancelled: confirmation arrived from a different user or company.";
          await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
            db.query(CANCEL_REPORT_SQL, [ctx.orgId, runId, reason]),
          );
          return { proceed: false, reason };
        }

        if (!confirmEvent.payload.confirmed) {
          const reason = "Cancelled by user before scanning >12 months.";
          await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
            db.query(CANCEL_REPORT_SQL, [ctx.orgId, runId, reason]),
          );
          return { proceed: false, reason };
        }

        await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
          db.query(UPDATE_REPORT_PROGRESS_SQL, [
            ctx.orgId,
            runId,
            "running",
            "read-sales-pages",
            35,
          ]),
        );
        return { proceed: true };
      });

      if (!confirmCheck.proceed) {
        return {
          runId,
          year,
          months,
          status: "cancelled",
          reason: confirmCheck.reason,
        };
      }
    }

    const allLines: ReportOrderLine[] = [];
    let offset = 0;
    let pageIndex = 1;

    while (true) {
      const pageLines = await step.do<ReportOrderLine[]>(
        `read-sales-page-${pageIndex}`,
        STEP_RETRY_CONFIG,
        async () => {
          const authority = await resolveConsumerAuthority(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!authority) {
            throw new Error(`Missing tenant routing for ${envelope.orgId}.`);
          }
          const ctx = buildWorkflowTenantContext(authority, envelope);
          const { result } = await routeForTenant(
            ctx,
            this.env as unknown as TenantDbEnv,
            async (db) => {
              const rows = await db.query<Record<string, unknown>>(
                READ_SPAN_ORDERS_PAGE_SQL,
                [ctx.orgId, year, months, REPORT_PAGE_SIZE, offset],
              );
              const pct = Math.min(80, 35 + pageIndex * 10);
              await db.query(UPDATE_REPORT_PROGRESS_SQL, [
                ctx.orgId,
                runId,
                "running",
                `read-sales-page-${pageIndex}`,
                pct,
              ]);
              return rows;
            },
          );
          return result.map((row) => ({
            orderId: String(row.orderId),
            orderDate: String(row.orderDate),
            customerId: String(row.customerId),
            customerName: String(row.customerName),
            productId: String(row.productId),
            productName: String(row.productName),
            quantity: Number(row.quantity),
            unitPriceCents: Number(row.unitPriceCents),
          }));
        },
      );

      allLines.push(...pageLines);
      if (pageLines.length < REPORT_PAGE_SIZE) {
        break;
      }
      offset += REPORT_PAGE_SIZE;
      pageIndex++;
    }

    const summary = await step.do<SalesReportSummary>(
      "compute-summary",
      async () => aggregateSalesReport(year, allLines),
    );

    if (!requireApproval) {
      await step.do("save-report-completed", STEP_RETRY_CONFIG, async () => {
        const authority = await resolveConsumerAuthority(
          this.env.AUTH_DB,
          envelope.orgId,
          envelope.userId,
        );
        if (!authority) {
          throw new Error(`Missing tenant routing for ${envelope.orgId}.`);
        }
        const ctx = buildWorkflowTenantContext(authority, envelope);
        await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
          db.query(COMPLETE_REPORT_SQL, [
            ctx.orgId,
            runId,
            ctx.userId,
            year,
            months,
            JSON.stringify(summary),
          ]),
        );
        return { completed: true };
      });

      return { runId, year, months, status: "completed", summary };
    }

    await step.do("save-report-draft", STEP_RETRY_CONFIG, async () => {
      const authority = await resolveConsumerAuthority(
        this.env.AUTH_DB,
        envelope.orgId,
        envelope.userId,
      );
      if (!authority) {
        throw new Error(`Missing tenant routing for ${envelope.orgId}.`);
      }
      const ctx = buildWorkflowTenantContext(authority, envelope);
      await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
        db.query(SAVE_REPORT_DRAFT_SQL, [
          ctx.orgId,
          runId,
          ctx.userId,
          year,
          months,
          JSON.stringify(summary),
        ]),
      );
      return { saved: true };
    });

    let approvalPayload: ManagerApprovalPayload;
    try {
      const approvalEvent = await step.waitForEvent<ManagerApprovalPayload>(
        "wait-for-manager-approval",
        {
          type: REPORT_APPROVAL_EVENT_TYPE,
          timeout: REPORT_APPROVAL_TIMEOUT,
        },
      );
      approvalPayload = approvalEvent.payload;
    } catch (err) {
      await step.do("mark-approval-timed-out", STEP_RETRY_CONFIG, async () => {
        const authority = await resolveConsumerAuthority(
          this.env.AUTH_DB,
          envelope.orgId,
          envelope.userId,
        );
        if (!authority) return;
        const ctx = buildWorkflowTenantContext(authority, envelope);
        const msg =
          err instanceof Error
            ? `Approval timed out or failed: ${err.message}`
            : "Timed out waiting for manager approval.";
        await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
          db.query(FAIL_REPORT_SQL, [ctx.orgId, runId, "wait-for-manager-approval", msg]),
        );
      });
      throw err;
    }

    const outcome = await step.do<{
      status: "published" | "refused";
      refusalReason?: string;
    }>(
      "verify-authority-and-publish",
      STEP_RETRY_CONFIG,
      async () =>
        authorizeAndPublishReport(
          this.env,
          envelope,
          approvalPayload.approverUserId,
        ),
    );

        return {
          runId,
          year,
          months,
          status: outcome.status,
          ...(outcome.refusalReason ? { refusalReason: outcome.refusalReason } : {}),
        };
      },
    );
  }
}
