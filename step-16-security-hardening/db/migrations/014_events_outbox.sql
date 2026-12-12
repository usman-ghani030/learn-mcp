-- Migration 014: Transactional outbox for Stockroom MCP Events (`order.created`,
-- `sales.threshold_reached`) under forced Row-Level Security.

CREATE TABLE IF NOT EXISTS public.event_outbox (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  created_by_user_id TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  delivery_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (delivery_status IN ('pending', 'queued', 'delivered', 'dead_lettered')),
  published_to_queue_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_created
  ON public.event_outbox (org_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_event_outbox_org_pending
  ON public.event_outbox (org_id, delivery_status, created_at ASC);

GRANT SELECT, INSERT, UPDATE ON public.event_outbox TO mcp_connector;
REVOKE TRUNCATE ON public.event_outbox FROM PUBLIC, mcp_connector, CURRENT_USER;

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.event_outbox;
CREATE POLICY tenant_isolation ON public.event_outbox
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
