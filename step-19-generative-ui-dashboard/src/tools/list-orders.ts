import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { ORDERS_TABLE_URI } from "../resources/ui.js";
import type { TenantContext } from "../tenant/context.js";
import { listOrders, ORDER_STATUSES } from "../db/queries.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Registers `list_orders`: cursor-paginated, filterable order summary reader
 * executed inside `forTenant`.
 */
export function registerListOrdersTool(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List Stockroom orders (Orders Table widget)",
      description:
        "Show the signed-in company's orders in an interactive paginated Orders Table widget (`ui://stockroom/orders-table.html`). Supports optional filters (`customerId`, `productId`, `status`, `fromDate`, `toDate`, `cursor`, `limit` 1-50, default 10). Use `monthly-sales-review` skill when combining orders with revenue and policy checks.",
      inputSchema: z.object({
        customerId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter to orders placed by a specific customer_id."),
        productId: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("Filter to orders containing a specific product_id."),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe("Filter by order lifecycle status."),
        fromDate: z
          .string()
          .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
          .optional()
          .describe("Inclusive start order date (YYYY-MM-DD)."),
        toDate: z
          .string()
          .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
          .optional()
          .describe("Inclusive end order date (YYYY-MM-DD)."),
        cursor: z
          .string()
          .max(256)
          .optional()
          .describe("Opaque `nextCursor` from a previous `list_orders` response."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Page size (1-50, default 10)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        connectionSource: z.string(),
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderDate: z.string(),
            status: z.string(),
            customerId: z.string(),
            customerName: z.string(),
            lineCount: z.number(),
            totalUnits: z.number(),
            totalCents: z.number(),
          }),
        ),
        hasMore: z.boolean(),
        nextCursor: z.string().nullable(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDERS_TABLE_URI,
        },
      },
    },
    async ({ customerId, productId, status, fromDate, toDate, cursor, limit }) => {
      try {
        const { result, source } = await runForTenant((db) =>
          listOrders(db, caller.orgId, {
            limit: limit ?? 10,
            ...(customerId ? { customerId } : {}),
            ...(productId ? { productId } : {}),
            ...(status ? { status } : {}),
            ...(fromDate ? { fromDate } : {}),
            ...(toDate ? { toDate } : {}),
            ...(cursor ? { cursor } : {}),
          }),
        );

        const summaryLines = result.orders.map(
          (o) =>
            `- ${o.orderId} (${o.orderDate}, ${o.status}) — ${o.customerName}: ${o.totalUnits} units, $${(o.totalCents / 100).toFixed(2)}`,
        );

        return {
          structuredContent: {
            orgId: caller.orgId,
            orgName: caller.orgName,
            connectionSource: source,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text:
                result.orders.length === 0
                  ? `No matching orders found for ${caller.orgName}.`
                  : `Showing ${result.orders.length} order(s) for ${caller.orgName} (via ${source}):\n${summaryLines.join("\n")}${result.hasMore ? `\nMore available — pass cursor="${result.nextCursor}"` : ""}`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
