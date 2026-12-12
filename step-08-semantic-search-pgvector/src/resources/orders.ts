import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import {
  getOrderById,
  getTenantSettings,
  listOrders,
} from "../db/queries.js";
import { tenantKey, type TenantContext } from "../tenant/context.js";
import type { RunTenantDbFn } from "../tools/shared.js";

/**
 * Registers tenant-scoped MCP resources:
 * - `stockroom://company/settings`: active company settings (KV cache -> Postgres).
 * - `stockroom://orders/{orderId}`: orders list & read scoped strictly to `ctx.orgId`.
 */
export function registerTenantResources(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  kv: KVNamespace | undefined,
  ctx: TenantContext,
) {
  server.registerResource(
    "company-settings",
    "stockroom://company/settings",
    {
      title: "Company settings",
      description: `Active Stockroom workspace settings for ${ctx.orgName} (${ctx.orgId}).`,
      mimeType: "application/json",
    },
    async (uri) => {
      const cacheKey = tenantKey(ctx, "settings");
      if (kv) {
        const cached = await kv.get(cacheKey);
        if (cached) {
          return {
            contents: [
              { uri: uri.href, mimeType: "application/json", text: cached },
            ],
          };
        }
      }

      const { result } = await runForTenant((db) =>
        getTenantSettings(db, ctx.orgId),
      );
      const body = JSON.stringify({ orgId: ctx.orgId, orgName: ctx.orgName, ...result }, null, 2);
      if (kv) {
        await kv.put(cacheKey, body, { expirationTtl: 300 });
      }
      return {
        contents: [{ uri: uri.href, mimeType: "application/json", text: body }],
      };
    },
  );

  server.registerResource(
    "tenant-order",
    new ResourceTemplate("stockroom://orders/{orderId}", {
      list: async () => {
        const { result } = await runForTenant((db) =>
          listOrders(db, ctx.orgId, { limit: 25 }),
        );
        return {
          resources: result.orders.map((order) => ({
            uri: `stockroom://orders/${encodeURIComponent(order.orderId)}`,
            name: order.orderId,
            description: `${order.orderDate} — ${order.customerName} (${order.status})`,
            mimeType: "application/json",
          })),
        };
      },
    }),
    {
      title: "Company order record",
      description:
        "Inspect one Stockroom order scoped to your active company.",
      mimeType: "application/json",
    },
    async (uri, { orderId }) => {
      const id = Array.isArray(orderId) ? orderId[0] : orderId;
      const { result } = await runForTenant((db) =>
        getOrderById(db, ctx.orgId, id),
      );
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );
}
