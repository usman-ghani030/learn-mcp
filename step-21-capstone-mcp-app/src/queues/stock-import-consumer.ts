import { recordStockMovement } from "../db/inventory.js";
import type { TenantContext, TenantEnvelope, TenantTier } from "../tenant/context.js";
import { routeForTenant, type TenantDbEnv, type TenantRouterRunner } from "../tenant/router.js";

export const STOCK_IMPORTS_QUEUE_NAME = "learn-mcp-step-21-stock-imports";
export const STOCK_IMPORTS_DLQ_NAME = "learn-mcp-step-21-stock-imports-dlq";

export interface StockImportMessage {
  importId: string;
  rows: Array<{ sku: string; deltaQty: number; note?: string }>;
}

export async function resolveInventoryAuthority(
  authDb: D1Database,
  orgId: string,
  userId: string,
): Promise<{
  orgId: string;
  orgName: string;
  tier: TenantTier;
  databaseBinding: string;
  memberRole: string | null;
  userEmail: string;
  userName: string;
} | null> {
  const orgRow = await authDb
    .prepare(
      `SELECT o.name AS orgName, COALESCE(t.tier, 'shared') AS tier, COALESCE(t.database_binding, 'HYPERDRIVE_SHARED') AS databaseBinding
       FROM organization o LEFT JOIN tenants t ON t.org_id = o.id WHERE o.id = ?1 LIMIT 1`,
    )
    .bind(orgId)
    .first<{ orgName: string; tier: TenantTier; databaseBinding: string }>();
  if (!orgRow) return null;

  const memberRow = await authDb
    .prepare(
      `SELECT m.role AS memberRole, u.email AS userEmail, u.name AS userName
       FROM member m JOIN "user" u ON u.id = m.userId WHERE m.organizationId = ?1 AND m.userId = ?2 LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ memberRole: string; userEmail: string; userName: string }>();

  return {
    orgId,
    orgName: orgRow.orgName,
    tier: orgRow.tier,
    databaseBinding: orgRow.databaseBinding,
    memberRole: memberRow?.memberRole ?? null,
    userEmail: memberRow?.userEmail ?? "",
    userName: memberRow?.userName ?? "Staff",
  };
}

export async function handleStockImportQueueBatch(
  batch: MessageBatch<TenantEnvelope<StockImportMessage>>,
  env: Env,
  runTenant?: TenantRouterRunner,
): Promise<void> {
  const isDlq = batch.queue === STOCK_IMPORTS_DLQ_NAME;

  for (const msg of batch.messages) {
    const envBody = msg.body;
    if (!envBody?.orgId || !envBody?.userId || !envBody?.payload?.importId) {
      msg.ack();
      continue;
    }

    const auth = await resolveInventoryAuthority(env.AUTH_DB, envBody.orgId, envBody.userId);
    if (!auth) {
      msg.ack();
      continue;
    }

    const ctx: TenantContext = {
      orgId: auth.orgId,
      orgName: auth.orgName,
      userId: envBody.userId,
      userName: auth.userName,
      email: auth.userEmail,
      role: auth.memberRole ?? "revoked",
      tier: auth.tier,
      databaseBinding: auth.databaseBinding,
      requestId: envBody.requestId,
    };

    if (!auth.memberRole || isDlq) {
      const reason = isDlq
        ? "Moved to DLQ after max retries."
        : `Refused: user ${envBody.userId} is no longer an active member of ${auth.orgName}.`;
      await routeForTenant(
        ctx,
        env as unknown as TenantDbEnv,
        (db) =>
          db.query(
            `UPDATE public.inventory_imports SET status = 'refused', refusal_reason = $3, updated_at = now() WHERE org_id = $1 AND import_id = $2`,
            [ctx.orgId, envBody.payload.importId, reason],
          ),
        runTenant,
      );
      msg.ack();
      continue;
    }

    let done = 0;
    let failed = 0;
    await routeForTenant(
      ctx,
      env as unknown as TenantDbEnv,
      async (db) => {
        for (const r of envBody.payload.rows) {
          try {
            await recordStockMovement(db, ctx.orgId, ctx.userId, {
              sku: r.sku,
              movementType: "adjustment",
              deltaQty: r.deltaQty,
              note: r.note ?? `Bulk import ${envBody.payload.importId}`,
            });
            done += 1;
          } catch {
            failed += 1;
          }
        }
        await db.query(
          `UPDATE public.inventory_imports
           SET status = $3, rows_done = $4, rows_failed = $5, updated_at = now()
           WHERE org_id = $1 AND import_id = $2`,
          [
            ctx.orgId,
            envBody.payload.importId,
            failed > 0 ? "completed_with_errors" : "completed",
            done,
            failed,
          ],
        );
      },
      runTenant,
    );
    msg.ack();
  }
}
