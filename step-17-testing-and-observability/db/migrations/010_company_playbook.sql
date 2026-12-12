-- Migration 010: Per-company sales playbook settings stored as plain data with
-- strict character limits and forced Row-Level Security (`app.tenant_id`).

CREATE TABLE IF NOT EXISTS public.company_playbook (
  org_id TEXT PRIMARY KEY,
  monthly_target_cents BIGINT NOT NULL DEFAULT 1500000 CHECK (monthly_target_cents >= 0),
  sales_targets_note TEXT NOT NULL DEFAULT 'Grow monthly non-cancelled revenue and clear pending orders over 7 days.'
    CHECK (char_length(sales_targets_note) BETWEEN 1 AND 500),
  product_terms_note TEXT NOT NULL DEFAULT 'Cold-chain SKUs ship under temperature seal; standard bulk items follow Net-30 after 3 COD orders.'
    CHECK (char_length(product_terms_note) BETWEEN 1 AND 500),
  sign_off_steps_note TEXT NOT NULL DEFAULT 'Discounts above 10% require written Finance Director approval prior to invoicing.'
    CHECK (char_length(sign_off_steps_note) BETWEEN 1 AND 500),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON public.company_playbook TO mcp_connector;
REVOKE TRUNCATE ON public.company_playbook FROM PUBLIC, mcp_connector, CURRENT_USER;

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_playbook;
CREATE POLICY tenant_isolation ON public.company_playbook
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
