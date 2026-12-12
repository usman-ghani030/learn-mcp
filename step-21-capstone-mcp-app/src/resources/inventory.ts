import type { McpServer } from "@modelcontextprotocol/server";
import { listStock, listSuppliers } from "../db/inventory.js";
import type { TenantContext } from "../tenant/context.js";
import type { RunTenantDbFn } from "../tools/shared.js";

export function registerInventoryResourcesAndPrompts(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  server.registerResource(
    "Stockroom Suppliers",
    "stockroom-inv://suppliers",
    {
      title: "Company Suppliers",
      description: "Tenant-scoped supplier directory and payment terms.",
      mimeType: "application/json",
    },
    async () => {
      const { result } = await runForTenant((db) => listSuppliers(db, caller.orgId));
      return {
        contents: [
          {
            uri: "stockroom-inv://suppliers",
            mimeType: "application/json",
            text: JSON.stringify({ orgId: caller.orgId, suppliers: result }, null, 2),
          },
        ],
      };
    },
  );

  server.registerResource(
    "Stockroom SKU Catalog",
    "stockroom-inv://catalog",
    {
      title: "Warehouse SKU Catalog",
      description: "Tenant-scoped active inventory SKUs and reorder points.",
      mimeType: "application/json",
    },
    async () => {
      const { result } = await runForTenant((db) =>
        listStock(db, caller.orgId, { limit: 100 }),
      );
      return {
        contents: [
          {
            uri: "stockroom-inv://catalog",
            mimeType: "application/json",
            text: JSON.stringify({ orgId: caller.orgId, items: result }, null, 2),
          },
        ],
      };
    },
  );

  server.registerPrompt(
    "weekly_stock_check",
    {
      title: "Weekly Stockroom Reorder Check",
      description: "Guided weekly low-stock audit, supplier-terms check, and PO drafting brief.",
    },
    async () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Run our weekly stock check for ${caller.orgName}: call get_inventory_dashboard, inspect low-stock SKUs with list_stock(lowStockOnly=true), verify supplier MOQ/receiving terms via search_supplier_terms with citations, and propose purchase orders without inventing supplier IDs.`,
          },
        },
      ],
    }),
  );
}
