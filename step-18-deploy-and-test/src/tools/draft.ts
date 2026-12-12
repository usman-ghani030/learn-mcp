import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DomainValidationError } from "../db/client.js";
import { createOrder } from "../db/queries.js";
import {
  MAX_DRAFT_ITEMS,
  MAX_ITEM_QUANTITY,
  getUserStateStub,
} from "../durable-objects/user-state.js";
import { ORDER_FORM_URI } from "../resources/ui.js";
import { recordSecurityAudit } from "../security/audit.js";
import { enforceDestructiveConfirmation } from "../security/confirmation.js";
import { tenantUserObjectName, type TenantContext } from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Registers Step 11 per-user draft order tools backed by the `UserState`
 * Durable Object (`org:<orgId>:user:<userId>`):
 * - `add_to_draft` (write, rate-limited, refreshes 24h cleanup alarm)
 * - `view_draft` (read-only)
 * - `clear_draft` (write, destructive, rate-limited)
 * - `submit_draft` (write, rate-limited, writes to Neon via `createOrder` and clears only after success)
 */
export function registerDraftTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  const draftSchema = z.object({
    draftId: z.string(),
    customerId: z.string().optional(),
    orderDate: z.string().optional(),
    items: z.array(
      z.object({
        productId: z.string(),
        quantity: z.number(),
      }),
    ),
    updatedAt: z.string(),
  });

  server.registerTool(
    "add_to_draft",
    {
      title: "Add items or details to draft order",
      description:
        "Save or update the signed-in user's persistent draft order in their `UserState` Durable Object across turns. Quantities for an existing `productId` accumulate cleanly. Resets a 24-hour cleanup alarm.",
      inputSchema: z.object({
        customerId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Customer ID to attach to the draft (e.g. 'cust_01')."),
        orderDate: z
          .string()
          .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
          .optional()
          .describe("Optional order date (YYYY-MM-DD)."),
        items: z
          .array(
            z.object({
              productId: z
                .string()
                .min(1)
                .max(64)
                .describe("Existing active product_id (e.g. 'prod_01')."),
              quantity: z
                .number()
                .int()
                .min(1)
                .max(MAX_ITEM_QUANTITY)
                .describe(`Whole unit quantity to add (1-${MAX_ITEM_QUANTITY}).`),
            }),
          )
          .max(MAX_DRAFT_ITEMS)
          .default([])
          .describe("Line items to add or increment in the draft order."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        userId: z.string(),
        objectName: z.string(),
        draft: draftSchema,
        alarmScheduledAt: z.string(),
        rateLimitRemaining: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customerId, orderDate, items }) => {
      try {
        if (!customerId && !orderDate && items.length === 0) {
          throw new DomainValidationError(
            "Provide at least one line item, a customerId, or an orderDate to add to the draft.",
          );
        }

        const rate = await enforceWriteRateLimit(env, caller, "add_to_draft");
        const stub = getUserStateStub(env, caller);
        const mutation = await stub.addToDraft({
          ...(customerId ? { customerId } : {}),
          ...(orderDate ? { orderDate } : {}),
          items,
        });

        return {
          structuredContent: {
            orgId: caller.orgId,
            userId: caller.userId,
            objectName: tenantUserObjectName(caller),
            draft: mutation.draft,
            alarmScheduledAt: mutation.alarmScheduledAt,
            rateLimitRemaining: rate?.remaining ?? 20,
          },
          content: [
            {
              type: "text" as const,
              text: `Updated draft ${mutation.draft.draftId} for ${caller.userName}: customer=${mutation.draft.customerId ?? "(not set yet)"}, ${mutation.draft.items.length} line item(s) (${mutation.draft.items.map((i) => `${i.productId} x${i.quantity}`).join(", ") || "none"}). Cleanup alarm set for ${mutation.alarmScheduledAt}.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View current draft order",
      description:
        "Read the signed-in user's current draft order from their `UserState` Durable Object without consuming write rate-limit quota.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        userId: z.string(),
        objectName: z.string(),
        hasDraft: z.boolean(),
        draft: draftSchema.nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const stub = getUserStateStub(env, caller);
        const draft = await stub.getDraft();
        const objectName = tenantUserObjectName(caller);

        return {
          structuredContent: {
            orgId: caller.orgId,
            userId: caller.userId,
            objectName,
            hasDraft: draft !== null,
            draft,
          },
          content: [
            {
              type: "text" as const,
              text: draft
                ? `Draft ${draft.draftId}: customer=${draft.customerId ?? "(unset)"}, orderDate=${draft.orderDate ?? "(default today)"}, items=${draft.items.map((i) => `${i.productId} x${i.quantity}`).join(", ") || "(empty)"} (updated ${draft.updatedAt}).`
                : `No active draft order for ${caller.userName} in ${caller.orgName}.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear draft order (Confirmation required)",
      description:
        "Destructive action: discard the signed-in user's current draft order and cancel its cleanup alarm in `UserState`. Requires elicitation or two-call confirmation phrase `CLEAR DRAFT`.",
      inputSchema: z.object({
        confirmationToken: z
          .string()
          .min(10)
          .max(4096)
          .optional()
          .describe("Sealed confirmation token (two-call fallback clients)."),
        confirmationPhrase: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Type `CLEAR DRAFT` to confirm discarding your draft order."),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirmationToken, confirmationPhrase }, ctx) => {
      const started = Date.now();
      try {
        await enforceWriteRateLimit(env, caller, "clear_draft");
        const stub = getUserStateStub(env, caller);
        const existing = await stub.getDraft();
        if (!existing) {
          return {
            structuredContent: {
              orgId: caller.orgId,
              userId: caller.userId,
              cleared: false,
              previousDraftId: null,
            },
            content: [
              {
                type: "text" as const,
                text: "No draft order was stored; nothing to clear.",
              },
            ],
          };
        }

        const confirm = await enforceDestructiveConfirmation({
          env,
          caller,
          ctx,
          supportsElicitation: Boolean(
            server.server.getClientCapabilities()?.elicitation,
          ),
          toolName: "clear_draft",
          actionArgs: { draftId: existing.draftId },
          expectedPhrase: "CLEAR DRAFT",
          summary: `Discard draft order ${existing.draftId} (${existing.items.length} line item(s)) for ${caller.orgName}.`,
          confirmationToken,
          confirmationPhrase,
        });
        if (!confirm.confirmed) {
          await recordSecurityAudit(runForTenant, caller, {
            toolName: "clear_draft",
            outcome: "confirmation_required",
            durationMs: Date.now() - started,
            detailSummary: `Awaiting confirmation to clear draft ${existing.draftId}.`,
          });
          return confirm.response;
        }

        const cleared = await stub.clearDraft();
        await recordSecurityAudit(runForTenant, caller, {
          toolName: "clear_draft",
          outcome: "allowed",
          durationMs: Date.now() - started,
          detailSummary: `Cleared draft ${cleared.previousDraftId}.`,
        });

        return {
          structuredContent: {
            orgId: caller.orgId,
            userId: caller.userId,
            ...cleared,
          },
          content: [
            {
              type: "text" as const,
              text: cleared.cleared
                ? `Cleared draft order ${cleared.previousDraftId}.`
                : "No draft order was stored; nothing to clear.",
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
    "submit_draft",
    {
      title: "Submit draft order to Neon",
      description:
        "Validate the signed-in user's current draft in `UserState`, save it permanently to Neon Postgres using `createOrder`, and clear the draft ONLY after Neon confirms the order. Renders the Order Confirmation receipt widget (`ui://stockroom/order-form.html`).",
      inputSchema: z.object({
        customerId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Optional customer_id override if not already set on the draft."),
        orderDate: z
          .string()
          .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
          .optional()
          .describe("Optional order date (YYYY-MM-DD) override."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        connectionSource: z.string(),
        draftCleared: z.boolean(),
        orderId: z.string(),
        orderDate: z.string(),
        status: z.string(),
        customerId: z.string(),
        customerName: z.string(),
        totalUnits: z.number(),
        totalCents: z.number(),
        items: z.array(
          z.object({
            lineNumber: z.number(),
            productId: z.string(),
            productName: z.string(),
            quantity: z.number(),
            unitPriceCents: z.number(),
            lineTotalCents: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_URI,
        },
      },
    },
    async ({ customerId, orderDate }) => {
      try {
        await enforceWriteRateLimit(env, caller, "submit_draft");
        const stub = getUserStateStub(env, caller);
        const draft = await stub.getDraft();

        if (!draft || draft.items.length === 0) {
          throw new DomainValidationError(
            "Your draft order is empty. Call `add_to_draft` with at least one product before calling `submit_draft`.",
          );
        }

        const resolvedCustomerId = customerId ?? draft.customerId;
        if (!resolvedCustomerId) {
          throw new DomainValidationError(
            "Your draft order does not have a customer yet. Pass `customerId` to `add_to_draft` or `submit_draft` first.",
          );
        }

        const resolvedOrderDate = orderDate ?? draft.orderDate;
        const { result, source } = await runForTenant((db) =>
          createOrder(db, caller.orgId, {
            customerId: resolvedCustomerId,
            items: draft.items,
            ...(resolvedOrderDate ? { orderDate: resolvedOrderDate } : {}),
          }),
        );

        // Clear the draft ONLY after Neon commits the order.
        await stub.clearDraft();

        return {
          structuredContent: {
            orgId: caller.orgId,
            connectionSource: source,
            draftCleared: true,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text: `Submitted draft ${draft.draftId} -> created order ${result.orderId} for ${result.customerName} (${result.orderDate}, ${result.status}): ${result.totalUnits} units across ${result.items.length} line(s), total $${(result.totalCents / 100).toFixed(2)}. Draft cleared.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
