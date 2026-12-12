-- Migration 012: Durable year-end sales report jobs driven by Cloudflare
-- Workflows (`generate-sales-report-step-13`) under forced Row-Level Security.

CREATE TABLE IF NOT EXISTS public.reports (
  org_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  report_year INTEGER NOT NULL CHECK (report_year BETWEEN 2000 AND 2100),
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'waiting_approval', 'published', 'refused', 'failed')),
  current_step TEXT NOT NULL DEFAULT 'queued',
  approved_by_user_id TEXT,
  refusal_reason TEXT,
  error_message TEXT,
  summary_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, run_id)
);

GRANT SELECT, INSERT, UPDATE ON public.reports TO mcp_connector;
REVOKE TRUNCATE ON public.reports FROM PUBLIC, mcp_connector, CURRENT_USER;

ALTER TABLE public.reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.reports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.reports;
CREATE POLICY tenant_isolation ON public.reports
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
