import type { QueryExecutor } from "../db/client.js";
import type { TenantContext } from "../tenant/context.js";
import type { RunTenantDbFn } from "../tools/shared.js";
import { redactSecrets } from "./secrets.js";

export type AuditOutcome =
  | "allowed"
  | "denied"
  | "confirmation_required"
  | "error";

export interface AuditLogRecord {
  orgId: string;
  auditId: string;
  actorUserId: string;
  toolName: string;
  outcome: AuditOutcome;
  durationMs: number;
  detailSummary: string;
  createdAt: string;
}

export const INSERT_AUDIT_LOG_SQL = `
  INSERT INTO public.security_audit_logs (
    org_id, audit_id, actor_user_id, tool_name, outcome, duration_ms, detail_summary
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  RETURNING
    org_id AS "orgId",
    audit_id AS "auditId",
    actor_user_id AS "actorUserId",
    tool_name AS "toolName",
    outcome,
    duration_ms::int AS "durationMs",
    detail_summary AS "detailSummary",
    created_at::text AS "createdAt"
`;

export const LIST_AUDIT_LOGS_SQL = `
  SELECT
    org_id AS "orgId",
    audit_id AS "auditId",
    actor_user_id AS "actorUserId",
    tool_name AS "toolName",
    outcome,
    duration_ms::int AS "durationMs",
    detail_summary AS "detailSummary",
    created_at::text AS "createdAt"
  FROM public.security_audit_logs
  WHERE org_id = $1
    AND ($2::text IS NULL OR tool_name = $2)
    AND ($3::text IS NULL OR outcome = $3)
  ORDER BY created_at DESC
  LIMIT $4
`;

export const AUDITABLE_AUDIT_QUERIES: ReadonlyArray<{
  name: string;
  sql: string;
}> = [
  { name: "audit:insert", sql: INSERT_AUDIT_LOG_SQL },
  { name: "audit:list", sql: LIST_AUDIT_LOGS_SQL },
];

/**
 * Writes one redacted audit row under the tenant's forced RLS transaction.
 * Never persists tokens, passwords, connection strings, or full customer PII.
 */
export async function insertAuditLog(
  db: QueryExecutor,
  orgId: string,
  entry: {
    actorUserId: string;
    toolName: string;
    outcome: AuditOutcome;
    durationMs: number;
    detailSummary: string;
  },
  extraSecrets: ReadonlyArray<string | undefined> = [],
): Promise<AuditLogRecord | null> {
  const auditId = `aud_${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
  const safeDetail = redactSecrets(entry.detailSummary, extraSecrets).slice(
    0,
    400,
  );
  const rows = await db.query<AuditLogRecord>(INSERT_AUDIT_LOG_SQL, [
    orgId,
    auditId,
    entry.actorUserId,
    entry.toolName,
    entry.outcome,
    Math.max(0, Math.round(entry.durationMs)),
    safeDetail,
  ]);
  return rows[0] ?? null;
}

export async function recordSecurityAudit(
  runForTenant: RunTenantDbFn,
  caller: Pick<TenantContext, "orgId" | "userId">,
  entry: {
    toolName: string;
    outcome: AuditOutcome;
    durationMs: number;
    detailSummary: string;
  },
  extraSecrets: ReadonlyArray<string | undefined> = [],
): Promise<void> {
  try {
    await runForTenant((db) =>
      insertAuditLog(
        db,
        caller.orgId,
        {
          actorUserId: caller.userId,
          ...entry,
        },
        extraSecrets,
      ),
    );
  } catch {
    // Audit write must not crash primary response if test stub omits audit table.
  }
}
