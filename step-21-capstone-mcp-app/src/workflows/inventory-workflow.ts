import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { getInventoryDashboardKpis, listStock } from "../db/inventory.js";
import { withSpan } from "../observability/telemetry.js";
import { resolveInventoryAuthority } from "../queues/stock-import-consumer.js";
import type { TenantContext, TenantEnvelope } from "../tenant/context.js";
import { routeForTenant, type TenantDbEnv } from "../tenant/router.js";

export interface ValuationParams {
  runId: string;
}

/**
 * Durable Cloudflare Workflow computing month-end stock valuation reports for
 * Stockroom Inventory, backing both MCP Tasks (`get_valuation_status`) and
 * plain fallback tools (`start_valuation_report`).
 */
export class StockValuationWorkflow extends WorkflowEntrypoint<
  Env,
  TenantEnvelope<ValuationParams>
> {
  async run(
    event: WorkflowEvent<TenantEnvelope<ValuationParams>>,
    step: WorkflowStep,
  ) {
    const envelope = event.payload;
    const { runId } = envelope.payload;

    return withSpan(
      "workflow.inventory_valuation",
      "workflow",
      { orgId: envelope.orgId, userId: envelope.userId, traceId: envelope.requestId, attributes: { runId } },
      async () => {
        await step.do("compute-valuation", async () => {
          const auth = await resolveInventoryAuthority(
            this.env.AUTH_DB,
            envelope.orgId,
            envelope.userId,
          );
          if (!auth || !auth.memberRole) {
            throw new Error(`User ${envelope.userId} is no longer active in ${envelope.orgId}.`);
          }
          const ctx: TenantContext = {
            orgId: auth.orgId,
            orgName: auth.orgName,
            userId: envelope.userId,
            userName: auth.userName,
            email: auth.userEmail,
            role: auth.memberRole,
            tier: auth.tier,
            databaseBinding: auth.databaseBinding,
            requestId: envelope.requestId,
          };

          await routeForTenant(ctx, this.env as unknown as TenantDbEnv, async (db) => {
            const kpis = await getInventoryDashboardKpis(db, ctx.orgId);
            const lowStockItems = await listStock(db, ctx.orgId, { lowStockOnly: true, limit: 25 });
            const summary = {
              generatedAt: new Date().toISOString(),
              ...kpis,
              lowStockSkus: lowStockItems.map((i) => ({
                sku: i.sku,
                name: i.name,
                qtyOnHand: i.qtyOnHand,
                reorderQty: i.reorderQty,
              })),
            };
            await db.query(
              `UPDATE public.inventory_valuations
               SET status = 'completed', progress_pct = 100, current_step = 'completed', summary_json = $3::jsonb, updated_at = now()
               WHERE org_id = $1 AND run_id = $2`,
              [ctx.orgId, runId, JSON.stringify(summary)],
            );
          });
        });
      },
    );
  }
}
