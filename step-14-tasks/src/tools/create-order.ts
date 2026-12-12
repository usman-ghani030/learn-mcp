import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ORDER_FORM_URI } from "../resources/ui.js";
import type { TenantContext } from "../tenant/context.js";
import { createOrder } from "../db/queries.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Registers `create_order`: validates input and creates an order header and
 * its line items atomically in one tenant-scoped transaction, snapshotting
 * current catalog prices into `unit_price_cents`.
 */
export function registerCreateOrderTool(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  registerAppTool(
    server,
    "create_order",
    {
      title: "Create Stockroom order",
      description:
        "Create a confirmed Stockroom order and render an interactive Order Confirmation receipt card (`ui://stockroom/order-form.html`). Use `open_order_form` first if the user wants to pick a customer or products interactively via a form; use `create_order` directly when customerId and productIds are already specified (and from inside the Order Form widget).",
      inputSchema: z.object({
        customerId: z
          .string()
          .min(1)
          .max(64)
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
    async ({ customerId, orderDate, items }) => {
      try {
        await enforceWriteRateLimit(env, caller, "create_order");
        const { result, source } = await runForTenant((db) =>
          createOrder(db, caller.orgId, {
            customerId,
            items,
            ...(orderDate ? { orderDate } : {}),
          }),
        );

        return {
          structuredContent: {
            orgId: caller.orgId,
            connectionSource: source,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text: `Created order ${result.orderId} for ${result.customerName} (${result.orderDate}, ${result.status}): ${result.totalUnits} units across ${result.items.length} line(s), total $${(result.totalCents / 100).toFixed(2)}.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
