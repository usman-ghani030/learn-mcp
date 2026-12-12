import type { JWTPayload } from "jose";

export type TenantTier = "shared" | "enterprise";

export interface TenantContext {
  orgId: string;
  orgName: string;
  userId: string;
  userName: string;
  email: string;
  role: string;
  tier: TenantTier;
  databaseBinding: string;
  requestId: string;
}

export interface TenantEnvelope<T = unknown> {
  orgId: string;
  userId: string;
  requestId: string;
  payload: T;
}

export class ForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ForbiddenError";
  }
}

function assertCleanSegment(label: string, value: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes(":") || /[\r\n\0]/.test(trimmed)) {
    throw new Error(`Invalid tenant key ${label} segment.`);
  }
  return trimmed;
}

/**
 * Builds a collision-free Workers KV key scoped to the verified caller's company:
 * `org:<orgId>:<part1>:<part2>...`.
 */
export function tenantKey(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgSegment = assertCleanSegment("orgId", ctx.orgId);
  if (parts.length === 0) {
    throw new Error("At least one key suffix part is required.");
  }
  const cleanParts = parts.map((p, idx) =>
    assertCleanSegment(`part[${idx}]`, p),
  );
  return `org:${orgSegment}:${cleanParts.join(":")}`;
}

/**
 * Builds a deterministic Durable Object instance name scoped to `ctx.orgId`.
 * Additional segments are sanitized individually so no colon or control char
 * can forge another tenant's key.
 */
export function tenantObjectName(
  ctx: Pick<TenantContext, "orgId">,
  ...parts: string[]
): string {
  const orgSegment = assertCleanSegment("orgId", ctx.orgId);
  if (parts.length === 0) {
    return `org:${orgSegment}`;
  }
  const cleanParts = parts.map((p, idx) =>
    assertCleanSegment(`objectPart[${idx}]`, p),
  );
  return `org:${orgSegment}:${cleanParts.join(":")}`;
}

/**
 * Builds the canonical per-user Durable Object name from verified JWT/D1
 * claims: `org:<orgId>:user:<userId>`. Never construct this from tool input.
 */
export function tenantUserObjectName(
  ctx: Pick<TenantContext, "orgId" | "userId">,
): string {
  return tenantObjectName(ctx, "user", ctx.userId);
}

/**
 * Wraps background queue messages, Workflow parameters, Tasks, and Events with
 * verified tenant identity so consumers can re-check membership before acting.
 */
export function createTenantEnvelope<T>(
  ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">,
  payload: T,
): TenantEnvelope<T> {
  return {
    orgId: assertCleanSegment("orgId", ctx.orgId),
    userId: assertCleanSegment("userId", ctx.userId),
    requestId: assertCleanSegment("requestId", ctx.requestId),
    payload,
  };
}

/**
 * Verifies the caller holds an administrative company role (`admin` or `owner`)
 * from the live D1 membership check.
 */
export function requireAdminRole(ctx: Pick<TenantContext, "role">): void {
  const normalized = ctx.role.toLowerCase();
  if (normalized !== "admin" && normalized !== "owner") {
    throw new ForbiddenError(
      "Forbidden (403): admin or owner role is required for this action.",
    );
  }
}

/**
 * Resolves the complete verified `TenantContext` once per request from the JWT
 * claims and live D1 membership + `tenants` registry lookup. Returns `null` if
 * the user is no longer an active member of the token's company.
 */
export async function resolveTenantContext(
  authDb: D1Database,
  claims: JWTPayload,
  requestId: string = crypto.randomUUID(),
): Promise<TenantContext | null> {
  const userId = typeof claims.sub === "string" ? claims.sub : undefined;
  const orgId = typeof claims.org_id === "string" ? claims.org_id : undefined;

  if (!userId || !orgId) {
    return null;
  }

  const row = await authDb
    .prepare(
      `SELECT
         m.role AS role,
         o.name AS orgName,
         u.email AS email,
         u.name AS userName,
         COALESCE(t.tier, 'shared') AS tier,
         COALESCE(t.database_binding, 'HYPERDRIVE_SHARED') AS databaseBinding
       FROM member m
       JOIN organization o ON o.id = m.organizationId
       JOIN user u ON u.id = m.userId
       LEFT JOIN tenants t ON t.org_id = o.id
       WHERE m.organizationId = ?1 AND m.userId = ?2
       LIMIT 1`,
    )
    .bind(orgId, userId)
    .first<{
      role: string;
      orgName: string;
      email: string;
      userName: string;
      tier: string;
      databaseBinding: string;
    }>();

  if (!row) {
    return null;
  }

  const tier: TenantTier = row.tier === "enterprise" ? "enterprise" : "shared";
  return {
    orgId,
    orgName: row.orgName,
    userId,
    userName: row.userName,
    email: row.email,
    role: row.role,
    tier,
    databaseBinding: row.databaseBinding,
    requestId,
  };
}
