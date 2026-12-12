import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DomainValidationError } from "../db/client.js";
import {
  CANCEL_REPORT_SQL,
  getReportByRunId,
  initReportRecord,
  mapRecordToMcpTaskStatus,
  type ReportRecord,
} from "../db/reports.js";
import { TASK_STATUS_URI } from "../resources/ui.js";
import {
  createTenantEnvelope,
  requireAdminRole,
  type TenantContext,
} from "../tenant/context.js";
import type { TenantRouterRunner } from "../tenant/router.js";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  authorizeTaskInputResponse,
  type SalesReportParams,
} from "../workflows/sales-report.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

/**
 * Registers Step 14 MCP Tasks + Step 13 fallback report tools:
 * - `generate_sales_report` (`execution: { taskSupport: "optional" }`, renders `TaskStatus` widget)
 * - `confirm_report_task` & `cancel_report_task` (UI widget & non-task client controls)
 * - `start_sales_report`, `get_report_status`, `approve_report` (Step 13 fallbacks)
 */
export function registerReportTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
  runTenant?: TenantRouterRunner,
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

  const startWorkflowBackedReport = async (params: {
    year: number;
    months: number;
    requireApproval: boolean;
  }) => {
    const runId = `rpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    if (!env.SALES_REPORT_WORKFLOW) {
      throw new DomainValidationError(
        "SALES_REPORT_WORKFLOW binding is not configured on this Worker.",
      );
    }

    const initialStep =
      params.months > 12 ? "await-large-report-confirm" : "queued";
    const { result } = await runForTenant((db) =>
      initReportRecord(
        db,
        caller.orgId,
        caller.userId,
        runId,
        params.year,
        params.months,
        10,
        initialStep,
      ),
    );

    const envelope = createTenantEnvelope<SalesReportParams>(caller, {
      runId,
      year: params.year,
      months: params.months,
      requireApproval: params.requireApproval,
    });

    await env.SALES_REPORT_WORKFLOW.create({
      id: runId,
      params: envelope,
    });

    return result;
  };

  const generateReportConfig = {
    title: "Generate sales report (MCP Task + TaskStatus widget)",
    description:
      "Start a long-running sales report task backed by Cloudflare Workflows and render the live `TaskStatus` widget (`ui://stockroom/task-status.html`). Supports optional `months` (1-60, default 12); reports over 12 months pause in `input_required` for user confirmation via `tasks/update` or `confirm_report_task`. Track progress via `tasks/get` or `get_report_status`.",
    inputSchema: z.object({
      year: z
        .number()
        .int()
        .min(2000)
        .max(2100)
        .optional()
        .describe("End calendar year to aggregate (defaults to current UTC year)."),
      months: z
        .number()
        .int()
        .min(1)
        .max(60)
        .optional()
        .describe("Lookback window in months (1-60, default 12; >12 asks confirmation)."),
    }),
    outputSchema: z.object({
      orgId: z.string(),
      taskId: z.string(),
      runId: z.string(),
      year: z.number(),
      months: z.number(),
      status: z.string(),
      taskStatus: z.string(),
      currentStep: z.string(),
      progressPct: z.number(),
      message: z.string(),
    }),
    execution: {
      taskSupport: "optional" as const,
    },
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: TASK_STATUS_URI,
      },
      tasks: {
        taskSupport: "optional" as const,
      },
    },
  };

  const genReportTool = registerAppTool(
    server,
    "generate_sales_report",
    generateReportConfig,
    async ({ year, months }) => {
      try {
        await enforceWriteRateLimit(env, caller, "generate_sales_report");
        const targetYear = year ?? new Date().getUTCFullYear();
        const targetMonths = months ?? 12;
        const result = await startWorkflowBackedReport({
          year: targetYear,
          months: targetMonths,
          requireApproval: false,
        });

        const taskStatus = targetMonths > 12 ? "input_required" : "working";
        const message =
          targetMonths > 12
            ? `Started sales report task ${result.runId} for ${targetYear} (${targetMonths} months). Because the span exceeds 12 months, it enters 'input_required'—confirm via \`tasks/update\` or \`confirm_report_task\`, or track with \`tasks/get\` / \`get_report_status\`.`
            : `Started sales report task ${result.runId} for ${targetYear} (${targetMonths} months). Track with \`tasks/get\` (result via \`tasks/result\`) or \`get_report_status\`.`;

        return {
          structuredContent: {
            orgId: caller.orgId,
            taskId: result.runId,
            runId: result.runId,
            year: result.reportYear,
            months: result.months,
            status: result.status,
            taskStatus,
            currentStep: result.currentStep,
            progressPct: result.progressPct,
            message,
          },
          content: [{ type: "text" as const, text: message }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
  (genReportTool as unknown as { execution?: { taskSupport: string } }).execution = {
    taskSupport: "optional",
  };

  registerAppTool(
    server,
    "confirm_report_task",
    {
      title: "Confirm or cancel large report task",
      description:
        "Provide confirmation (`confirm: true/false`) for a sales report task waiting in `input_required` (> 12 months). Verifies the caller matches the task owner and still belongs to the company.",
      inputSchema: z.object({
        taskId: z
          .string()
          .min(4)
          .max(64)
          .describe("Task/run ID waiting in `input_required`."),
        confirm: z
          .boolean()
          .describe("Set `true` to continue generating the multi-year report, or `false` to cancel."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        runId: z.string(),
        taskId: z.string(),
        year: z.number(),
        months: z.number(),
        status: z.string(),
        taskStatus: z.string(),
        currentStep: z.string(),
        progressPct: z.number(),
        refusalReason: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
      },
    },
    async ({ taskId, confirm }) => {
      try {
        await enforceWriteRateLimit(env, caller, "confirm_report_task");
        const { result: record } = await runForTenant((db) =>
          getReportByRunId(db, caller.orgId, taskId),
        );
        if (!record) {
          throw new DomainValidationError(
            `Task '${taskId}' not found in ${caller.orgName}.`,
          );
        }

        await authorizeTaskInputResponse(
          env,
          {
            orgId: record.orgId,
            userId: record.createdByUserId,
            requestId: caller.requestId,
            payload: {
              runId: record.runId,
              year: record.reportYear,
              months: record.months,
            },
          },
          caller,
          confirm,
          runTenant,
        );

        const { result: updated } = await runForTenant((db) =>
          getReportByRunId(db, caller.orgId, taskId),
        );
        const rec = updated ?? record;
        const taskStatus = mapRecordToMcpTaskStatus(rec, null);
        return {
          structuredContent: {
            orgId: caller.orgId,
            runId: rec.runId,
            taskId: rec.runId,
            year: rec.reportYear,
            months: rec.months,
            status: rec.status,
            taskStatus,
            currentStep: rec.currentStep,
            progressPct: rec.progressPct,
            refusalReason: rec.refusalReason ?? null,
          },
          content: [
            {
              type: "text" as const,
              text: `Task ${rec.runId} updated -> ${rec.status} (${rec.currentStep}).`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "cancel_report_task",
    {
      title: "Cancel sales report task",
      description:
        "Terminate the running Workflow instance and cancel one of the signed-in company's sales report tasks.",
      inputSchema: z.object({
        taskId: z
          .string()
          .min(4)
          .max(64)
          .describe("Task/run ID to cancel."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        runId: z.string(),
        taskId: z.string(),
        year: z.number(),
        months: z.number(),
        status: z.string(),
        taskStatus: z.string(),
        currentStep: z.string(),
        progressPct: z.number(),
        refusalReason: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
      },
    },
    async ({ taskId }) => {
      try {
        await enforceWriteRateLimit(env, caller, "cancel_report_task");
        const { result: record } = await runForTenant((db) =>
          getReportByRunId(db, caller.orgId, taskId),
        );
        if (!record) {
          throw new DomainValidationError(
            `Task '${taskId}' not found in ${caller.orgName}.`,
          );
        }

        if (env.SALES_REPORT_WORKFLOW) {
          try {
            const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
            await instance.terminate();
          } catch {
            // Ignore if already terminated or mocked.
          }
        }

        const reason = `Cancelled by ${caller.userName} (${caller.userId}).`;
        const { result: rows } = await runForTenant((db) =>
          db.query<ReportRecord>(CANCEL_REPORT_SQL, [caller.orgId, taskId, reason]),
        );
        const rec = rows[0] ?? {
          ...record,
          status: "cancelled" as const,
          currentStep: "cancelled",
          refusalReason: reason,
        };
        return {
          structuredContent: {
            orgId: caller.orgId,
            runId: rec.runId,
            taskId: rec.runId,
            year: rec.reportYear,
            months: rec.months,
            status: rec.status,
            taskStatus: "cancelled",
            currentStep: rec.currentStep,
            progressPct: rec.progressPct,
            refusalReason: rec.refusalReason ?? reason,
          },
          content: [
            {
              type: "text" as const,
              text: `Cancelled task ${rec.runId}.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  // Step 13 fallback tools (work in every client regardless of beta Tasks support)
  server.registerTool(
    "start_sales_report",
    {
      title: "Start approval-gated sales report (Step 13 fallback)",
      description:
        "Fallback tool for clients without MCP Tasks: starts a `generate-sales-report` Workflow that pauses for manager approval via `approve_report`, returning `runId` immediately.",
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
        const result = await startWorkflowBackedReport({
          year: targetYear,
          months: 12,
          requireApproval: true,
        });

        const message = `Started durable year-end sales report ${result.runId} for ${caller.orgName} (${targetYear}). Poll \`get_report_status\` with runId "${result.runId}", then call \`approve_report\` (admin) when it reaches 'waiting_approval'.`;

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

  registerAppTool(
    server,
    "get_report_status",
    {
      title: "Get sales report status (TaskStatus widget)",
      description:
        "Inspect current progress, Workflow engine status, and summary (when finished) for one of the signed-in company's sales report runs/tasks, rendering the `TaskStatus` widget.",
      inputSchema: z.object({
        runId: z
          .string()
          .min(4)
          .max(64)
          .describe("Workflow runId / taskId returned by `generate_sales_report` or `start_sales_report`."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        runId: z.string(),
        taskId: z.string(),
        year: z.number(),
        months: z.number(),
        status: z.enum([
          "running",
          "waiting_approval",
          "input_required",
          "completed",
          "published",
          "cancelled",
          "refused",
          "failed",
        ]),
        taskStatus: z.string(),
        currentStep: z.string(),
        progressPct: z.number(),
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
      _meta: {
        ui: {
          resourceUri: TASK_STATUS_URI,
        },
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

        const taskStatus = mapRecordToMcpTaskStatus(record, workflowEngineStatus);
        const lines = [
          `Report ${record.runId} (${record.reportYear}, ${record.months} mo) [${record.status} / task:${taskStatus}] — step: ${record.currentStep} (${record.progressPct}%)${workflowEngineStatus ? ` (engine: ${workflowEngineStatus})` : ""}.`,
        ];
        if (record.refusalReason) {
          lines.push(`Reason: ${record.refusalReason}`);
        }
        if (record.errorMessage) {
          lines.push(`Error: ${record.errorMessage}`);
        }
        if (record.summaryJson) {
          const t = record.summaryJson.totals;
          lines.push(
            `Summary: ${t.orderCount} non-cancelled order(s), ${t.totalUnits} total units, revenue $${(t.revenueCents / 100).toFixed(2)}.`,
          );
        }

        return {
          structuredContent: {
            orgId: caller.orgId,
            runId: record.runId,
            taskId: record.runId,
            year: record.reportYear,
            months: record.months,
            status: record.status,
            taskStatus,
            currentStep: record.currentStep,
            progressPct: record.progressPct,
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
        if (record.status === "published" || record.status === "completed") {
          throw new DomainValidationError(
            `Report '${runId}' is already ${record.status}.`,
          );
        }
        if (
          record.status === "refused" ||
          record.status === "failed" ||
          record.status === "cancelled"
        ) {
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
