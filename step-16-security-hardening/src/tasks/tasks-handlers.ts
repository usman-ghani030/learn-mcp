import type { McpServer } from "@modelcontextprotocol/server";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  CANCEL_REPORT_SQL,
  getReportByRunId,
  listReportsForOrg,
  mapRecordToMcpTaskStatus,
  type ReportRecord,
} from "../db/reports.js";
import type { TenantContext } from "../tenant/context.js";
import type { RunTenantDbFn } from "../tools/shared.js";
import { authorizeTaskInputResponse } from "../workflows/sales-report.js";
import type { TenantRouterRunner } from "../tenant/router.js";

function toWireTask(record: ReportRecord, engineStatus?: string | null) {
  const status = mapRecordToMcpTaskStatus(record, engineStatus);
  const statusMessage =
    record.refusalReason ??
    record.errorMessage ??
    (status === "input_required"
      ? `Report spans ${record.months} months (>12). Confirm with tasks/update to proceed.`
      : `Stage: ${record.currentStep} (${record.progressPct}%)`);

  return {
    taskId: record.runId,
    status,
    statusMessage,
    createdAt: record.createdAt,
    lastUpdatedAt: record.updatedAt,
    ttl: 86_400_000,
    pollInterval: 2000,
    _meta: {
      orgId: record.orgId,
      year: record.reportYear,
      months: record.months,
      currentStep: record.currentStep,
      progressPct: record.progressPct,
      ...(status === "input_required"
        ? {
            inputSchema: {
              type: "object",
              properties: {
                confirm: {
                  type: "boolean",
                  description: `Confirm scanning ${record.months} months (> 1 year) of sales orders.`,
                },
              },
              required: ["confirm"],
            },
          }
        : {}),
    },
  };
}

/**
 * Registers the standard MCP Tasks protocol handlers (`tasks/get`,
 * `tasks/result`, `tasks/cancel`, `tasks/update`, `tasks/list`) on `server.server`
 * backed by the caller's verified `TenantContext` and the `SALES_REPORT_WORKFLOW`
 * Cloudflare Workflow. Foreign task IDs return the exact same `"Task not found"`
 * error as nonexistent IDs so existence is never leaked across companies.
 */
export function registerTasksProtocolHandlers(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
  runTenant?: TenantRouterRunner,
) {
  server.server.registerCapabilities({
    tasks: {
      list: {},
      cancel: {},
      requests: {
        tools: {
          call: {},
        },
      },
    },
  } as Record<string, unknown>);

  const getOwnedReportOrThrow = async (taskId: string) => {
    const { result } = await runForTenant((db) =>
      getReportByRunId(db, caller.orgId, taskId),
    );
    if (!result) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Task '${taskId}' not found.`,
      );
    }
    let engineStatus: string | null = null;
    if (env.SALES_REPORT_WORKFLOW) {
      try {
        const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
        engineStatus = (await instance.status()).status;
      } catch {
        engineStatus = null;
      }
    }
    return { record: result, engineStatus };
  };

  server.server.setRequestHandler(
    "tasks/get" as never,
    {
      params: z.object({
        taskId: z.string().min(1).max(128),
      }),
    } as never,
    (async ({ taskId }: { taskId: string }) => {
      const { record, engineStatus } = await getOwnedReportOrThrow(taskId);
      return toWireTask(record, engineStatus);
    }) as never,
  );

  server.server.setRequestHandler(
    "tasks/list" as never,
    {
      params: z.object({
        cursor: z.string().optional(),
      }),
    } as never,
    (async () => {
      const { result } = await runForTenant((db) =>
        listReportsForOrg(db, caller.orgId, 25),
      );
      return {
        tasks: result.map((r) => toWireTask(r, null)),
      };
    }) as never,
  );

  server.server.setRequestHandler(
    "tasks/result" as never,
    {
      params: z.object({
        taskId: z.string().min(1).max(128),
      }),
    } as never,
    (async ({ taskId }: { taskId: string }) => {
      const { record, engineStatus } = await getOwnedReportOrThrow(taskId);
      const taskStatus = mapRecordToMcpTaskStatus(record, engineStatus);

      if (taskStatus === "working" || taskStatus === "input_required") {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Task '${taskId}' is not finished yet (status: ${taskStatus}, step: ${record.currentStep}).`,
        );
      }

      if (taskStatus === "cancelled" || taskStatus === "failed") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text:
                record.refusalReason ??
                record.errorMessage ??
                `Task '${taskId}' ended with status '${taskStatus}'.`,
            },
          ],
        };
      }

      const summary = record.summaryJson;
      return {
        structuredContent: {
          orgId: caller.orgId,
          taskId: record.runId,
          year: record.reportYear,
          months: record.months,
          status: record.status,
          summary,
        },
        content: [
          {
            type: "text",
            text: summary
              ? `Sales Report (${record.reportYear}, ${record.months} mo): ${summary.totals.orderCount} non-cancelled order(s), ${summary.totals.totalUnits} unit(s), revenue $${(summary.totals.revenueCents / 100).toFixed(2)}.`
              : `Sales Report '${taskId}' completed.`,
          },
        ],
      };
    }) as never,
  );

  server.server.setRequestHandler(
    "tasks/cancel" as never,
    {
      params: z.object({
        taskId: z.string().min(1).max(128),
      }),
    } as never,
    (async ({ taskId }: { taskId: string }) => {
      const { record } = await getOwnedReportOrThrow(taskId);

      if (env.SALES_REPORT_WORKFLOW) {
        try {
          const instance = await env.SALES_REPORT_WORKFLOW.get(taskId);
          await instance.terminate();
        } catch {
          // Ignore if Workflow handle already terminated or mocked cleanly.
        }
      }

      const reason = `Cancelled by ${caller.userName} (${caller.userId}).`;
      const { result: updatedRows } = await runForTenant((db) =>
        db.query<ReportRecord>(CANCEL_REPORT_SQL, [caller.orgId, taskId, reason]),
      );

      return toWireTask(updatedRows[0] ?? { ...record, status: "cancelled", currentStep: "cancelled", refusalReason: reason }, "terminated");
    }) as never,
  );

  server.server.setRequestHandler(
    "tasks/update" as never,
    {
      params: z.object({
        taskId: z.string().min(1).max(128),
        action: z.enum(["confirm", "cancel"]).optional(),
        confirmed: z.boolean().optional(),
        input: z
          .object({
            confirm: z.boolean().optional(),
          })
          .optional(),
      }),
    } as never,
    (async (params: {
      taskId: string;
      action?: "confirm" | "cancel";
      confirmed?: boolean;
      input?: { confirm?: boolean };
    }) => {
      const { record } = await getOwnedReportOrThrow(params.taskId);
      const confirmed =
        params.confirmed ??
        params.input?.confirm ??
        (params.action === "confirm"
          ? true
          : params.action === "cancel"
            ? false
            : undefined);

      if (confirmed === undefined) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          "Provide `confirmed: boolean` (or `input: { confirm }` / `action`) to update task.",
        );
      }

      const outcome = await authorizeTaskInputResponse(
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
        confirmed,
        runTenant,
      );

      const refreshed = await getOwnedReportOrThrow(params.taskId);
      return {
        ...toWireTask(refreshed.record, refreshed.engineStatus),
        updateOutcome: outcome,
      };
    }) as never,
  );
}
