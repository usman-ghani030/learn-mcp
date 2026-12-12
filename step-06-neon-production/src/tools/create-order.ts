import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { VerifiedCaller } from "../auth/better-auth.js";
import { createOrder } from "../db/queries.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Registers `create_order`: validates input and creates an order header and
 * its line items atomically in one tenant-scoped transaction, snapshotting
 * current catalog prices into `unit_price_cents`.
 */
export function registerCreateOrderTool(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  caller: VerifiedCaller,
) {
  server.registerTool(
    "create_order",
    {
      title: "Create Stockroom order",
      description:
        "Create a new confirmed Stockroom order for an existing customer in the signed-in company. Validates that the customer and every product exist and are active, writes the order header and line items in a single atomic transaction, and copies each product's current catalog price into `unit_price_cents`.",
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
        connectionSource: z.enum(["hyperdrive", "direct", "test"]),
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
    },
    async ({ customerId, orderDate, items }) => {
      try {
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
