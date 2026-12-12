import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { LIST_AUDIT_LOGS_SQL, type AuditLogRecord } from "../security/audit.js";
import { requireAdminRole, type TenantContext } from "../tenant/context.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

/**
 * Admin-only tool returning redacted tool-call audit logs scoped strictly to
 * `caller.orgId`.
 */
export function registerSecurityTools(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  server.registerTool(
    "list_security_audit_logs",
    {
      title: "List company security audit logs (Admin)",
      description:
        "Admin-only tool returning recent tool-call audit log entries for your company (tool, actor userId, outcome, duration, redacted summary). Never exposes secrets or personal details.",
      inputSchema: z.object({
        toolName: z
          .string()
          .min(1)
          .max(64)
          .regex(/^[a-z0-9_]+$/i)
          .optional()
          .describe("Optional filter by tool name."),
        outcome: z
          .enum(["allowed", "denied", "confirmation_required", "error"])
          .optional()
          .describe("Optional filter by audit outcome."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .default(25)
          .optional(),
      }),
      scopeChallenge: requireScopes("sales:read"),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ toolName, outcome, limit }) => {
      try {
        requireAdminRole(caller);
        const pageLimit = Math.min(Math.max(limit ?? 25, 1), 100);
        const { result: logs, source } = await runForTenant((db) =>
          db.query<AuditLogRecord>(LIST_AUDIT_LOGS_SQL, [
            caller.orgId,
            toolName ?? null,
            outcome ?? null,
            pageLimit,
          ]),
        );

        const textLines =
          logs.length === 0
            ? [`No security audit entries found for ${caller.orgName}.`]
            : [
                `Security audit log for ${caller.orgName} (${logs.length} entries):`,
                ...logs.map(
                  (l) =>
                    `- [${l.createdAt}] ${l.toolName} by ${l.actorUserId} -> ${l.outcome} (${l.durationMs}ms): ${l.detailSummary}`,
                ),
              ];

        return {
          structuredContent: {
            orgId: caller.orgId,
            connectionSource: source,
            logs,
          },
          content: [{ type: "text" as const, text: textLines.join("\n") }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
