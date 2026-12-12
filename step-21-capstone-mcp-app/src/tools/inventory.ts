import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  getInventoryDashboardKpis,
  listStock,
  listSuppliers,
  recordStockMovement,
} from "../db/inventory.js";
import { getUserStateStub } from "../durable-objects/user-state.js";
import { KPI_DASHBOARD_URI, STOCK_TABLE_URI } from "../resources/ui.js";
import { recordSecurityAudit } from "../security/audit.js";
import { enforceDestructiveConfirmation } from "../security/confirmation.js";
import { tenantKey, type TenantContext } from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

export function registerInventoryCoreTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  registerAppTool(
    server,
    "get_inventory_dashboard",
    {
      title: "Inventory Executive KPI Dashboard (KPI widget)",
      description:
        "Return a compact warehouse KPI card (`ui://stockroom-inv/kpi-dashboard.html`) with inventory valuation, active SKUs, low-stock alert count, open POs, pending approvals, top supplier, and active UserState PO draft lines. Use when the manager asks for an overview, valuation snapshot, or stockroom pulse.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: KPI_DASHBOARD_URI } },
    },
    async () => {
      try {
        const draftPromise = (async () => {
          try {
            if (!env.USER_STATE) return null;
            return await getUserStateStub(env, caller).getPoDraft();
          } catch {
            return null;
          }
        })();

        const { result, source } = await runForTenant((db) =>
          getInventoryDashboardKpis(db, caller.orgId),
        );
        const draft = await draftPromise;

        const payload = {
          orgId: caller.orgId,
          orgName: caller.orgName,
          connectionSource: source,
          kpis: result,
          draft: {
            lineCount: draft?.lines.length ?? 0,
            supplierId: draft?.supplierId ?? null,
          },
        };
        return {
          content: [
            {
              type: "text" as const,
              text: `${caller.orgName}: ${result.totalSkus} SKUs (${result.lowStockCount} low stock), $${(result.totalValuationCents / 100).toFixed(2)} valuation, ${result.openPoCount} open POs (${result.pendingApprovalCount} awaiting approval), ${payload.draft.lineCount} PO draft line(s).`,
            },
          ],
          structuredContent: payload,
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  registerAppTool(
    server,
    "list_stock",
    {
      title: "List warehouse stock levels (Stock Table widget)",
      description:
        "Show the signed-in company's SKU inventory, reorder points, and low-stock status in an interactive Stock Table widget (`ui://stockroom-inv/stock-table.html`). Supports `lowStockOnly`, `category`, `sku`, and `limit`.",
      inputSchema: z.object({
        lowStockOnly: z.boolean().optional().describe("Show only SKUs at or below reorder point."),
        category: z.string().max(64).optional(),
        sku: z.string().max(64).optional(),
        limit: z.number().int().min(1).max(100).default(25).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: STOCK_TABLE_URI } },
    },
    async ({ lowStockOnly, category, sku, limit }) => {
      try {
        const { result } = await runForTenant((db) =>
          listStock(db, caller.orgId, { lowStockOnly, category, sku, limit }),
        );
        return {
          content: [
            {
              type: "text" as const,
              text: `${caller.orgName}: ${result.length} SKU(s) returned${lowStockOnly ? " (low stock filter)" : ""}.`,
            },
          ],
          structuredContent: {
            orgId: caller.orgId,
            orgName: caller.orgName,
            lowStockOnly: Boolean(lowStockOnly),
            items: result,
          },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "list_suppliers",
    {
      title: "List suppliers (KV-cached per company)",
      description:
        "Return the signed-in company's suppliers, lead times, and Net payment terms (cached briefly per company in Workers KV).",
      inputSchema: z.object({ refresh: z.boolean().optional() }),
      scopeChallenge: requireScopes("sales:read"),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ refresh }) => {
      try {
        const kvKey = tenantKey(caller, "suppliers", "v1");
        if (!refresh && env.TENANT_SETTINGS) {
          const cached = await env.TENANT_SETTINGS.get(kvKey, "json");
          if (cached) {
            return {
              content: [{ type: "text" as const, text: `Loaded cached suppliers for ${caller.orgName}.` }],
              structuredContent: { orgId: caller.orgId, source: "kv-cache", suppliers: cached },
            };
          }
        }
        const { result, source } = await runForTenant((db) => listSuppliers(db, caller.orgId));
        if (env.TENANT_SETTINGS) {
          await env.TENANT_SETTINGS.put(kvKey, JSON.stringify(result), { expirationTtl: 120 });
        }
        return {
          content: [{ type: "text" as const, text: `${caller.orgName}: ${result.length} supplier(s).` }],
          structuredContent: { orgId: caller.orgId, source, suppliers: result },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "record_stock_movement",
    {
      title: "Record warehouse stock receipt, issue, or adjustment",
      description:
        "Update SKU stock on hand atomically in Neon Postgres (`receipt`, `issue`, or `adjustment`). Write-offs / negative adjustments exceeding 5 units require explicit phrase confirmation via elicitation or two-call `confirmationToken`.",
      inputSchema: z.object({
        sku: z.string().min(1).max(64),
        movementType: z.enum(["receipt", "issue", "adjustment"]),
        deltaQty: z.number().int().min(-10_000).max(10_000),
        note: z.string().max(300).optional(),
        confirmationToken: z.string().max(1024).optional(),
        confirmationPhrase: z.string().max(128).optional(),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ sku, movementType, deltaQty, note, confirmationToken, confirmationPhrase }, ctx) => {
      const started = Date.now();
      try {
        const isLargeWriteOff =
          (movementType === "issue" && Math.abs(deltaQty) > 5) ||
          (movementType === "adjustment" && deltaQty < -5);

        if (isLargeWriteOff) {
          const confirm = await enforceDestructiveConfirmation({
            env,
            caller,
            ctx,
            supportsElicitation: Boolean(ctx.mcpReq && (ctx as { clientCaps?: { elicitation?: unknown } }).clientCaps?.elicitation),
            toolName: "record_stock_movement",
            expectedPhrase: sku,
            summary: `Write off / deduct ${Math.abs(deltaQty)} units from ${sku} (${movementType}).`,
            actionArgs: { sku, movementType, deltaQty, note: note ?? "" },
            confirmationToken,
            confirmationPhrase,
          });
          if (!confirm.confirmed) {
            return confirm.response;
          }
        }

        await enforceWriteRateLimit(env, caller, "record_stock_movement");
        const { result } = await runForTenant((db) =>
          recordStockMovement(db, caller.orgId, caller.userId, {
            sku,
            movementType,
            deltaQty,
            note,
          }),
        );
        await recordSecurityAudit(runForTenant, caller, {
          toolName: "record_stock_movement",
          outcome: "allowed",
          durationMs: Date.now() - started,
          detailSummary: `${movementType} ${deltaQty} on ${sku}`,
        });
        return {
          content: [
            {
              type: "text" as const,
              text: `Recorded ${movementType} (${deltaQty}) on ${sku}. New qty on hand: ${result.newQtyOnHand}${result.lowStock ? " (LOW STOCK ALERT)" : ""}.`,
            },
          ],
          structuredContent: { orgId: caller.orgId, ...result },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
