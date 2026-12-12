import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { cancelOrder, getOrderById } from "../db/queries.js";
import { recordSecurityAudit } from "../security/audit.js";
import { enforceDestructiveConfirmation } from "../security/confirmation.js";
import { collectKnownEnvSecrets } from "../security/secrets.js";
import { wrapUntrustedText } from "../security/untrusted.js";
import type { TenantContext } from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

/**
 * Registers `cancel_order` (destructive, `sales:write` scope, rate-limited,
 * elicitation + sealed `requestState` / two-call fallback requiring the exact
 * `orderId` to confirm, plus structured audit logging).
 */
export function registerCancelOrderTool(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  server.registerTool(
    "cancel_order",
    {
      title: "Cancel Stockroom order (Confirmation required)",
      description:
        "Destructive action: cancels an existing order in your company. Requires explicit confirmation via elicitation (or two-call sealed `confirmationToken` + `confirmationPhrase` matching the exact `orderId`).",
      inputSchema: z.object({
        orderId: z
          .string()
          .min(3)
          .max(64)
          .regex(/^[A-Za-z0-9_-]+$/, "Order ID contains invalid characters.")
          .describe("Exact order_id to cancel (e.g. 'ord_01')."),
        confirmationToken: z
          .string()
          .min(10)
          .max(4096)
          .optional()
          .describe("Sealed token returned by the first confirmation prompt (fallback clients)."),
        confirmationPhrase: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Exact orderId typed by the user to confirm cancellation (fallback clients)."),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ orderId, confirmationToken, confirmationPhrase }, ctx) => {
      const started = Date.now();
      try {
        await enforceWriteRateLimit(env, caller, "cancel_order");
        const { result: preview } = await runForTenant((db) =>
          getOrderById(db, caller.orgId, orderId),
        );

        const supportsElicitation = Boolean(
          server.server.getClientCapabilities()?.elicitation,
        );
        const safeCustomer = wrapUntrustedText("CUSTOMER", preview.customerName);
        const confirm = await enforceDestructiveConfirmation({
          env,
          caller,
          ctx,
          supportsElicitation,
          toolName: "cancel_order",
          actionArgs: { orderId },
          expectedPhrase: orderId,
          summary: `Cancel order ${orderId} (${preview.orderDate}, customer ${safeCustomer}, ${preview.items.length} line item(s)) permanently.`,
          confirmationToken,
          confirmationPhrase,
        });

        if (!confirm.confirmed) {
          await recordSecurityAudit(
            runForTenant,
            caller,
            {
              toolName: "cancel_order",
              outcome: "confirmation_required",
              durationMs: Date.now() - started,
              detailSummary: `Awaiting confirmation to cancel ${orderId}.`,
            },
            [...collectKnownEnvSecrets(env)],
          );
          return confirm.response;
        }

        const { result: cancelled } = await runForTenant((db) =>
          cancelOrder(db, caller.orgId, orderId),
        );

        await recordSecurityAudit(
          runForTenant,
          caller,
          {
            toolName: "cancel_order",
            outcome: "allowed",
            durationMs: Date.now() - started,
            detailSummary: `Cancelled order ${cancelled.orderId}.`,
          },
          [...collectKnownEnvSecrets(env)],
        );

        return {
          structuredContent: {
            orgId: caller.orgId,
            ...cancelled,
          },
          content: [
            {
              type: "text" as const,
              text: `Cancelled order ${cancelled.orderId} (${cancelled.orderDate}) in ${caller.orgName}.`,
            },
          ],
        };
      } catch (err) {
        await recordSecurityAudit(
          runForTenant,
          caller,
          {
            toolName: "cancel_order",
            outcome: "denied",
            durationMs: Date.now() - started,
            detailSummary: `cancel_order rejected for ${orderId}: ${err instanceof Error ? err.message : "error"}`,
          },
          [...collectKnownEnvSecrets(env)],
        );
        return formatToolError(err, [...collectKnownEnvSecrets(env)]);
      }
    },
  );
}
