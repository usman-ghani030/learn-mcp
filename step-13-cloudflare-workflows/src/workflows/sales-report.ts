import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
  type WorkflowStepConfig,
} from "cloudflare:workers";
import {
  FAIL_REPORT_SQL,
  PUBLISH_REPORT_SQL,
  READ_YEAR_ORDERS_PAGE_SQL,
  REFUSE_REPORT_SQL,
  SAVE_REPORT_DRAFT_SQL,
  aggregateSalesReport,
  initReportRecord,
  type ReportOrderLine,
  type SalesReportSummary,
} from "../db/reports.js";
import { resolveConsumerAuthority } from "../queues/order-import-consumer.js";
import type { TenantContext, TenantEnvelope } from "../tenant/context.js";
import {
  routeForTenant,
  type TenantDbEnv,
  type TenantRouterRunner,
} from "../tenant/router.js";

export const REPORT_APPROVAL_EVENT_TYPE = "manager-approval";
export const REPORT_PAGE_SIZE = 50;
export const REPORT_APPROVAL_TIMEOUT = "7 days";

export interface SalesReportParams {
  runId: string;
  year: number;
}

export interface ManagerApprovalPayload {
  approverUserId: string;
  approvedAt: string;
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
  envelope: TenantEnvelope<SalesReportParams>,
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
 * Re-checks live D1 authority right before publishing:
 * 1. The approving user must still hold `admin` or `owner` in `orgId`.
 * 2. The user who started the run must still be an active member of `orgId`.
 * Refuses publishing and records `status = 'refused'` with a clear reason if either fails.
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
 * Durable Cloudflare Workflow for year-end sales reporting:
 * 1. `init-report`: records `running` row idempotently under `org_id + run_id`.
 * 2. `read-sales-page-N`: reads non-cancelled year orders in deterministic pages.
 * 3. `compute-summary`: aggregates monthly, product, and customer totals.
 * 4. `save-report-draft`: idempotently stores `summary_json` with status `waiting_approval`.
 * 5. `wait-for-manager-approval`: pauses with zero CPU until `approve_report` sends the event.
 * 6. `verify-authority-and-publish`: re-verifies admin/member rights in D1 and publishes or refuses.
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
    const { runId, year } = envelope.payload;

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
      await routeForTenant(ctx, this.env as unknown as TenantDbEnv, (db) =>
        initReportRecord(db, ctx.orgId, ctx.userId, runId, year, "read-sales-pages"),
      );
      return { ok: true };
    });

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
            (db) =>
              db.query<Record<string, unknown>>(READ_YEAR_ORDERS_PAGE_SQL, [
                ctx.orgId,
                year,
                REPORT_PAGE_SIZE,
                offset,
              ]),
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
          JSON.stringify(summary),
        ]),
      );
      return { saved: true };
    });

    // While paused here, the Workflow instance uses zero CPU until the event arrives or times out.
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
      status: outcome.status,
      ...(outcome.refusalReason ? { refusalReason: outcome.refusalReason } : {}),
    };
  }
}
