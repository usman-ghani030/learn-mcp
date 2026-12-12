-- Migration 011: Background bulk CSV order import tracking and idempotent row
-- processing state under forced Row-Level Security (`app.tenant_id`).

CREATE TABLE IF NOT EXISTS public.imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  created_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'processing', 'completed', 'completed_with_errors', 'refused')),
  refusal_reason TEXT,
  total_rows INTEGER NOT NULL DEFAULT 0 CHECK (total_rows >= 0),
  rows_done INTEGER NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed INTEGER NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS public.import_rows (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number >= 1),
  status TEXT NOT NULL CHECK (status IN ('done', 'failed')),
  order_id TEXT,
  error_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id) ON DELETE CASCADE
);

GRANT SELECT, INSERT, UPDATE ON public.imports, public.import_rows TO mcp_connector;
REVOKE TRUNCATE ON public.imports, public.import_rows FROM PUBLIC, mcp_connector, CURRENT_USER;

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.imports;
CREATE POLICY tenant_isolation ON public.imports
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.import_rows;
CREATE POLICY tenant_isolation ON public.import_rows
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
