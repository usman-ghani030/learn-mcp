import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { recordOrderEventsInTx } from "../db/events.js";
import {
  createOrder,
  getCompanyPlaybook,
  getTenantSettings,
} from "../db/queries.js";
import { publishOutboxEventsToQueue } from "../queues/events-consumer.js";
import { ORDER_FORM_URI } from "../resources/ui.js";
import { recordSecurityAudit } from "../security/audit.js";
import type { TenantContext } from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Registers `create_order`: validates input, creates order + line items AND
 * writes `order.created` / `sales.threshold_reached` rows to `event_outbox` in
 * one atomic Postgres transaction, then publishes committed events to `EVENTS_QUEUE`.
 */
export function registerCreateOrderTool(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  const createOrderConfig = {
    title: "Create Stockroom order",
    description:
      "Create a confirmed Stockroom order and render an interactive Order Confirmation receipt card (`ui://stockroom/order-form.html`). Atomically writes `order.created` (and `sales.threshold_reached` when monthly sales cross the threshold) to the outbox queue. Use `open_order_form` first if the user wants an interactive form.",
    inputSchema: z.object({
      customerId: z
        .string()
        .min(1)
        .max(64)
        .regex(/^[A-Za-z0-9_-]+$/, "Invalid customerId format.")
        .describe("Existing customer_id in your company (e.g. 'cust_01')."),
      orderDate: z
        .string()
        .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
        .optional()
        .describe("Order date (YYYY-MM-DD); defaults to today UTC."),
      items: z
        .array(
          z.object({
            productId: z
              .string()
              .min(1)
              .max(64)
              .regex(/^[A-Za-z0-9_-]+$/, "Invalid productId format.")
              .describe("Existing active product_id (e.g. 'prod_01')."),
            quantity: z
              .number()
              .int()
              .min(1)
              .max(10_000)
              .describe("Whole unit quantity (1-10000)."),
          }),
        )
        .min(1, "At least one line item is required.")
        .max(25, "Maximum 25 line items per order.")
        .describe("Order line items."),
    }),
    outputSchema: z.object({
      orgId: z.string(),
      connectionSource: z.string(),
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
      emittedEvents: z.array(
        z.object({
          eventId: z.string(),
          eventType: z.string(),
        }),
      ),
    }),
    scopeChallenge: requireScopes("sales:write"),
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
  };

  registerAppTool(
    server,
    "create_order",
    createOrderConfig,
    async ({ customerId, orderDate, items }) => {
      const started = Date.now();
      try {
        await enforceWriteRateLimit(env, caller, "create_order");
        const { result, source } = await runForTenant(async (db) => {
          const created = await createOrder(db, caller.orgId, {
            customerId,
            items,
            ...(orderDate ? { orderDate } : {}),
          });
          const [settings, playbook] = await Promise.all([
            getTenantSettings(db, caller.orgId),
            getCompanyPlaybook(db, caller.orgId),
          ]);
          const outboxEvents = await recordOrderEventsInTx(
            db,
            caller.orgId,
            caller.userId,
            created,
            {
              currency: settings.currency,
              monthlyThresholdCents: playbook.monthlyTargetCents,
            },
          );
          return { created, outboxEvents };
        });

        await publishOutboxEventsToQueue(
          env,
          runForTenant,
          caller,
          result.outboxEvents,
        );

        const emittedEvents = result.outboxEvents.map((e) => ({
          eventId: e.eventId,
          eventType: e.eventType,
        }));
        const eventsNote =
          emittedEvents.length > 0
            ? ` Queued event(s): ${emittedEvents.map((e) => `${e.eventType} (${e.eventId})`).join(", ")}.`
            : "";

        await recordSecurityAudit(runForTenant, caller, {
          toolName: "create_order",
          outcome: "allowed",
          durationMs: Date.now() - started,
          detailSummary: `Created order ${result.created.orderId} (${result.created.totalUnits} units).`,
        });

        return {
          structuredContent: {
            orgId: caller.orgId,
            connectionSource: source,
            ...result.created,
            emittedEvents,
          },
          content: [
            {
              type: "text" as const,
              text: `Created order ${result.created.orderId} for ${result.created.customerName} (${result.created.orderDate}, ${result.created.status}): ${result.created.totalUnits} units across ${result.created.items.length} line(s), total $${(result.created.totalCents / 100).toFixed(2)}.${eventsNote}`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err, [
          env.BETTER_AUTH_SECRET,
          env.REQUEST_STATE_HMAC_SECRET,
          env.DATABASE_URL,
        ]);
      }
    },
  );
}
