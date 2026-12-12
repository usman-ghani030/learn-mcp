import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getOrderFormCatalog } from "../db/queries.js";
import { ORDER_FORM_URI } from "../resources/ui.js";
import type { TenantContext } from "../tenant/context.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

/**
 * Registers `open_order_form`: loads the active company's customers & catalog
 * products inside `forTenant` and launches the interactive React `OrderForm`
 * widget (`ui://stockroom/order-form.html`), which calls `create_order` back.
 */
export function registerOpenOrderFormTool(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  registerAppTool(
    server,
    "open_order_form",
    {
      title: "Open Order Entry Form widget",
      description:
        "Open the interactive Order Entry Form widget (`ui://stockroom/order-form.html`) pre-loaded with the signed-in company's active customers and catalog products. Use this whenever the user asks for a form to place or enter a new order, or hasn't picked specific product IDs yet.",
      inputSchema: z.object({
        defaultCustomerId: z
          .string()
          .max(64)
          .optional()
          .describe("Optional customer_id to pre-select in the order form."),
      }),
      outputSchema: z.object({
        mode: z.literal("form"),
        orgId: z.string(),
        orgName: z.string(),
        defaultCustomerId: z.string().optional(),
        customers: z.array(
          z.object({
            customerId: z.string(),
            name: z.string(),
            city: z.string(),
          }),
        ),
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            catalogPriceCents: z.number(),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: ORDER_FORM_URI,
        },
      },
    },
    async ({ defaultCustomerId }) => {
      try {
        const { result } = await runForTenant((db) =>
          getOrderFormCatalog(db, caller.orgId),
        );

        return {
          structuredContent: {
            mode: "form" as const,
            orgId: caller.orgId,
            orgName: caller.orgName,
            ...(defaultCustomerId ? { defaultCustomerId } : {}),
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text: `Opened order entry form for ${caller.orgName} with ${result.customers.length} customer(s) and ${result.products.length} active product(s).`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
