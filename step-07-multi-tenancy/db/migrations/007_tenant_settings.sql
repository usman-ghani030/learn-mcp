-- Migration 007: Per-company settings stored in Neon Postgres with FORCED RLS
-- and cached in Workers KV under tenantKey(ctx, "settings").

CREATE TABLE IF NOT EXISTS public.tenant_settings (
  org_id TEXT PRIMARY KEY,
  currency CHAR(3) NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  high_value_threshold_cents INTEGER NOT NULL DEFAULT 50000 CHECK (high_value_threshold_cents >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON public.tenant_settings TO mcp_connector;
REVOKE TRUNCATE ON public.tenant_settings FROM PUBLIC, mcp_connector, CURRENT_USER;

ALTER TABLE public.tenant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tenant_settings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.tenant_settings;
CREATE POLICY tenant_isolation ON public.tenant_settings
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
