import {
  MARK_IMPORT_REFUSED_SQL,
  applyImportBatchInTenant,
  isTransientImportError,
  recordDeadLetterBatchInTenant,
  type ImportBatchMessage,
} from "../db/imports.js";
import { verifySubscriptionActiveAtRuntime } from "../billing/guard.js";
import type { TenantContext, TenantEnvelope, TenantTier } from "../tenant/context.js";
import { routeForTenant, type TenantDbEnv, type TenantRouterRunner } from "../tenant/router.js";

export const ORDER_IMPORTS_QUEUE_NAME = "learn-mcp-step-20-order-imports";
export const ORDER_IMPORTS_DLQ_NAME = "learn-mcp-step-20-order-imports-dlq";
export const ALLOWED_IMPORT_ROLES = new Set(["owner", "admin", "member"]);

export interface ConsumerTenantRoute {
  orgId: string;
  orgName: string;
  tier: TenantTier;
  databaseBinding: string;
  memberRole: string | null;
  userEmail: string;
  userName: string;
}

/**
 * Resolves live tenant routing + active membership role from D1 at queue
 * consumption time. Even if a user has been removed, the organization's DB
 * routing still loads so we can mark the import `refused` under RLS.
 */
export async function resolveConsumerAuthority(
  authDb: D1Database,
  orgId: string,
  userId: string,
): Promise<ConsumerTenantRoute | null> {
  const orgRow = await authDb
    .prepare(
      `SELECT
         o.name AS orgName,
         COALESCE(t.tier, 'shared') AS tier,
         COALESCE(t.database_binding, 'HYPERDRIVE_SHARED') AS databaseBinding
       FROM organization o
       LEFT JOIN tenants t ON t.org_id = o.id
       WHERE o.id = ?1
       LIMIT 1`,
    )
    .bind(orgId)
    .first<{
      orgName: string;
      tier: string;
      databaseBinding: string;
    }>();

  if (!orgRow) {
    return null;
  }

  const memberRow = await authDb
    .prepare(
      `SELECT m.role AS role, u.email AS email, u.name AS userName
       FROM member m
       JOIN user u ON u.id = m.userId
       WHERE m.organizationId = ?1 AND m.userId = ?2
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{ role: string; email: string; userName: string }>();

  return {
    orgId,
    orgName: orgRow.orgName,
    tier: orgRow.tier === "enterprise" ? "enterprise" : "shared",
    databaseBinding: orgRow.databaseBinding,
    memberRole: memberRow?.role ?? null,
    userEmail: memberRow?.email ?? "revoked@stockroom.local",
    userName: memberRow?.userName ?? "Revoked User",
  };
}

function buildEnvelopeTenantContext(
  route: ConsumerTenantRoute,
  envelope: Pick<TenantEnvelope<unknown>, "userId" | "requestId">,
): TenantContext {
  return {
    orgId: route.orgId,
    orgName: route.orgName,
    userId: envelope.userId,
    userName: route.userName,
    email: route.userEmail,
    role: route.memberRole ?? "revoked",
    tier: route.tier,
    databaseBinding: route.databaseBinding,
    requestId: envelope.requestId,
  };
}

/**
 * Handles both the main `learn-mcp-step-12-order-imports` queue and its
 * dead-letter queue (`learn-mcp-step-12-order-imports-dlq`).
 */
export async function handleOrderImportQueueBatch(
  batch: MessageBatch<TenantEnvelope<ImportBatchMessage>>,
  env: Env,
  runTenant?: TenantRouterRunner,
): Promise<void> {
  const isDlq = batch.queue === ORDER_IMPORTS_DLQ_NAME;

  for (const message of batch.messages) {
    const envelope = message.body;
    if (
      !envelope ||
      typeof envelope.orgId !== "string" ||
      typeof envelope.userId !== "string" ||
      !envelope.payload?.importId ||
      !Array.isArray(envelope.payload.rows)
    ) {
      message.ack();
      continue;
    }

    try {
      const authority = await resolveConsumerAuthority(
        env.AUTH_DB,
        envelope.orgId,
        envelope.userId,
      );
      if (!authority) {
        message.ack();
        continue;
      }

      const ctx = buildEnvelopeTenantContext(authority, envelope);

      if (isDlq) {
        await routeForTenant(
          ctx,
          env as unknown as TenantDbEnv,
          (db) =>
            recordDeadLetterBatchInTenant(
              db,
              ctx.orgId,
              envelope.payload.importId,
              envelope.payload.rows,
              "Exhausted queue retries and moved to dead-letter queue (transient failure).",
            ),
          runTenant,
        );
        message.ack();
        continue;
      }

      const normalizedRole = authority.memberRole?.toLowerCase() ?? "";
      const requiredRole = envelope.payload.requiredRole;
      const rolePermitted =
        Boolean(authority.memberRole) &&
        ALLOWED_IMPORT_ROLES.has(normalizedRole) &&
        (requiredRole !== "admin" ||
          normalizedRole === "admin" ||
          normalizedRole === "owner");

      if (!rolePermitted) {
        const refusalReason = !authority.memberRole
          ? `Refused: user ${envelope.userId} is no longer a member of ${authority.orgName}.`
          : requiredRole === "admin"
            ? `Refused: user ${envelope.userId} was demoted from required 'admin' role to '${authority.memberRole}'.`
            : `Refused: role '${authority.memberRole}' is not permitted to import orders.`;

        await routeForTenant(
          ctx,
          env as unknown as TenantDbEnv,
          (db) =>
            db.query(MARK_IMPORT_REFUSED_SQL, [
              ctx.orgId,
              envelope.payload.importId,
              refusalReason,
            ]),
          runTenant,
        );
        message.ack();
        continue;
      }

      const billingCheck = await verifySubscriptionActiveAtRuntime(
        env,
        ctx,
        runTenant,
      );
      if (!billingCheck.active) {
        const subReason = `Refused: company subscription is '${billingCheck.status}' on plan '${billingCheck.planId}'.`;
        await routeForTenant(
          ctx,
          env as unknown as TenantDbEnv,
          (db) =>
            db.query(MARK_IMPORT_REFUSED_SQL, [
              ctx.orgId,
              envelope.payload.importId,
              subReason,
            ]),
          runTenant,
        );
        message.ack();
        continue;
      }

      await routeForTenant(
        ctx,
        env as unknown as TenantDbEnv,
        (db) =>
          applyImportBatchInTenant(
            db,
            ctx.orgId,
            envelope.payload.importId,
            envelope.payload.rows,
          ),
        runTenant,
      );
      message.ack();
    } catch (err) {
      console.error("[order-import-consumer] error:", err);
      if (!isDlq && isTransientImportError(err)) {
        message.retry({ delaySeconds: 10 });
      } else {
        message.ack();
      }
    }
  }
}
