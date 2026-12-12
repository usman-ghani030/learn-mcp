-- Migration 015: Structured per-tenant security & tool-call audit log
-- under forced Row-Level Security. Never stores secrets or raw PII.

CREATE TABLE IF NOT EXISTS public.security_audit_logs (
  org_id TEXT NOT NULL,
  audit_id TEXT NOT NULL,
  actor_user_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  outcome TEXT NOT NULL
    CHECK (outcome IN ('allowed', 'denied', 'confirmation_required', 'error')),
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  detail_summary TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, audit_id)
);

CREATE INDEX IF NOT EXISTS idx_security_audit_org_created
  ON public.security_audit_logs (org_id, created_at DESC);

GRANT SELECT, INSERT ON public.security_audit_logs TO mcp_connector;
REVOKE TRUNCATE, UPDATE, DELETE ON public.security_audit_logs FROM PUBLIC, mcp_connector, CURRENT_USER;

ALTER TABLE public.security_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.security_audit_logs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.security_audit_logs;
CREATE POLICY tenant_isolation ON public.security_audit_logs
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
