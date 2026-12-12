import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DomainValidationError } from "../db/client.js";
import { getReportByRunId, initReportRecord } from "../db/reports.js";
import {
  createTenantEnvelope,
  requireAdminRole,
  type TenantContext,
} from "../tenant/context.js";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  type SalesReportParams,
} from "../workflows/sales-report.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

/**
 * Registers Step 13 Cloudflare Workflows tools for year-end sales reporting:
 * - `start_sales_report`: launches `SALES_REPORT_WORKFLOW`, stores initial run row, returns `runId` immediately.
 * - `get_report_status`: tenant-scoped lookup of current step, workflow engine status, and concise summary.
 * - `approve_report`: admin-only event sender (`step.waitForEvent`) resuming the publish step.
 */
export function registerReportTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  const reportSummarySchema = z.object({
    year: z.number(),
    totals: z.object({
      orderCount: z.number(),
      totalUnits: z.number(),
      revenueCents: z.number(),
    }),
    byMonth: z.array(
      z.object({
        month: z.string(),
        orderCount: z.number(),
        totalUnits: z.number(),
        revenueCents: z.number(),
      }),
    ),
    topProducts: z.array(
      z.object({
        productId: z.string(),
        productName: z.string(),
        totalUnits: z.number(),
        revenueCents: z.number(),
      }),
    ),
    topCustomers: z.array(
      z.object({
        customerId: z.string(),
        customerName: z.string(),
        orderCount: z.number(),
        revenueCents: z.number(),
      }),
    ),
  });

  server.registerTool(
    "start_sales_report",
    {
      title: "Start year-end sales report (Workflow)",
      description:
        "Start a durable `generate-sales-report` Cloudflare Workflow for the signed-in company and year, returning `runId` immediately. Track progress with `get_report_status` and publish with `approve_report`.",
      inputSchema: z.object({
        year: z
          .number()
          .int()
          .min(2000)
          .max(2100)
          .optional()
          .describe("Calendar year to aggregate (2000-2100; defaults to current UTC year)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        runId: z.string(),
        year: z.number(),
        status: z.string(),
        currentStep: z.string(),
        message: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ year }) => {
      try {
        await enforceWriteRateLimit(env, caller, "start_sales_report");
        const targetYear = year ?? new Date().getUTCFullYear();
        const runId = `rpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

        if (!env.SALES_REPORT_WORKFLOW) {
          throw new DomainValidationError(
            "SALES_REPORT_WORKFLOW binding is not configured on this Worker.",
          );
        }

        const { result } = await runForTenant((db) =>
          initReportRecord(db, caller.orgId, caller.userId, runId, targetYear, "queued"),
        );

        const envelope = createTenantEnvelope<SalesReportParams>(caller, {
          runId,
          year: targetYear,
        });

        await env.SALES_REPORT_WORKFLOW.create({
          id: runId,
          params: envelope,
        });

        const message = `Started durable year-end sales report ${runId} for ${caller.orgName} (${targetYear}). Poll \`get_report_status\` with runId "${runId}" to watch its steps, then call \`approve_report\` (admin) when it reaches 'waiting_approval'.`;

        return {
          structuredContent: {
            orgId: caller.orgId,
            runId: result.runId,
            year: result.reportYear,
            status: result.status,
            currentStep: result.currentStep,
            message,
          },
          content: [{ type: "text" as const, text: message }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Inspect the current step, status, error/refusal details, and summary (when ready) for one of the signed-in company's sales report Workflow runs.",
      inputSchema: z.object({
        runId: z
          .string()
          .min(4)
          .max(64)
          .describe("Workflow runId returned by `start_sales_report`."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        runId: z.string(),
        year: z.number(),
        status: z.enum([
          "running",
          "waiting_approval",
          "published",
          "refused",
          "failed",
        ]),
        currentStep: z.string(),
        workflowEngineStatus: z.string().nullable(),
        approvedByUserId: z.string().nullable(),
        refusalReason: z.string().nullable(),
        errorMessage: z.string().nullable(),
        publishedAt: z.string().nullable(),
        summary: reportSummarySchema.nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ runId }) => {
      try {
        const { result: record } = await runForTenant((db) =>
          getReportByRunId(db, caller.orgId, runId),
        );

        if (!record) {
          throw new DomainValidationError(
            `Report run '${runId}' was not found in ${caller.orgName}.`,
          );
        }

        let workflowEngineStatus: string | null = null;
        if (env.SALES_REPORT_WORKFLOW) {
          try {
            const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
            const wfStatus = await instance.status();
            workflowEngineStatus = wfStatus.status;
          } catch {
            workflowEngineStatus = null;
          }
        }

        const lines = [
          `Report ${record.runId} (${record.reportYear}) [${record.status}] — step: ${record.currentStep}${workflowEngineStatus ? ` (engine: ${workflowEngineStatus})` : ""}.`,
        ];
        if (record.refusalReason) {
          lines.push(`Refusal reason: ${record.refusalReason}`);
        }
        if (record.errorMessage) {
          lines.push(`Error: ${record.errorMessage}`);
        }
        if (record.summaryJson) {
          const t = record.summaryJson.totals;
          lines.push(
            `Summary: ${t.orderCount} non-cancelled order(s), ${t.totalUnits} total units, revenue ${(t.revenueCents / 100).toFixed(2)}.`,
          );
        }

        return {
          structuredContent: {
            orgId: caller.orgId,
            runId: record.runId,
            year: record.reportYear,
            status: record.status,
            currentStep: record.currentStep,
            workflowEngineStatus,
            approvedByUserId: record.approvedByUserId ?? null,
            refusalReason: record.refusalReason ?? null,
            errorMessage: record.errorMessage ?? null,
            publishedAt: record.publishedAt ?? null,
            summary: record.summaryJson ?? null,
          },
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve & publish sales report (admin only)",
      description:
        "Admin-only tool that sends the `manager-approval` event to a waiting sales report Workflow run in the signed-in company so its publish step verifies authority and publishes the report.",
      inputSchema: z.object({
        runId: z
          .string()
          .min(4)
          .max(64)
          .describe("Workflow runId currently waiting for approval."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        runId: z.string(),
        approvedByUserId: z.string(),
        eventSent: z.boolean(),
        message: z.string(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ runId }) => {
      try {
        await enforceWriteRateLimit(env, caller, "approve_report");
        requireAdminRole(caller);

        const { result: record } = await runForTenant((db) =>
          getReportByRunId(db, caller.orgId, runId),
        );

        if (!record) {
          throw new DomainValidationError(
            `Report run '${runId}' was not found in ${caller.orgName}.`,
          );
        }
        if (record.status === "published") {
          throw new DomainValidationError(
            `Report '${runId}' is already published.`,
          );
        }
        if (record.status === "refused" || record.status === "failed") {
          throw new DomainValidationError(
            `Report '${runId}' ended with status '${record.status}' and cannot be approved.`,
          );
        }

        if (!env.SALES_REPORT_WORKFLOW) {
          throw new DomainValidationError(
            "SALES_REPORT_WORKFLOW binding is not configured on this Worker.",
          );
        }

        const instance = await env.SALES_REPORT_WORKFLOW.get(runId);
        await instance.sendEvent({
          type: REPORT_APPROVAL_EVENT_TYPE,
          payload: {
            approverUserId: caller.userId,
            approvedAt: new Date().toISOString(),
          },
        });

        const message = `Sent approval event from ${caller.userName} (${caller.userId}) to report run ${runId}. Call \`get_report_status\` in a moment to confirm publication.`;

        return {
          structuredContent: {
            orgId: caller.orgId,
            runId,
            approvedByUserId: caller.userId,
            eventSent: true,
            message,
          },
          content: [{ type: "text" as const, text: message }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
