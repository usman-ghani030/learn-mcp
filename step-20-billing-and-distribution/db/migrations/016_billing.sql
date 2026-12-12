-- Migration 016: Step 20 SaaS plans, per-company subscriptions, Checkout sessions,
-- and idempotent Stripe webhook ledger under forced Row-Level Security.

CREATE TABLE IF NOT EXISTS public.billing_plans (
  plan_id TEXT PRIMARY KEY CHECK (plan_id IN ('free', 'pro', 'team')),
  display_name TEXT NOT NULL,
  monthly_price_cents INTEGER NOT NULL CHECK (monthly_price_cents >= 0),
  monthly_tool_limit INTEGER NOT NULL CHECK (monthly_tool_limit > 0),
  monthly_report_limit INTEGER NOT NULL CHECK (monthly_report_limit > 0),
  monthly_import_limit INTEGER NOT NULL CHECK (monthly_import_limit > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO public.billing_plans (
  plan_id, display_name, monthly_price_cents, monthly_tool_limit, monthly_report_limit, monthly_import_limit
) VALUES
  ('free', 'Free Starter', 0, 100, 5, 2),
  ('pro', 'Stockroom Pro', 2900, 1000, 50, 50),
  ('team', 'Stockroom Team', 9900, 5000, 250, 250)
ON CONFLICT (plan_id) DO UPDATE SET
  display_name = EXCLUDED.display_name,
  monthly_price_cents = EXCLUDED.monthly_price_cents,
  monthly_tool_limit = EXCLUDED.monthly_tool_limit,
  monthly_report_limit = EXCLUDED.monthly_report_limit,
  monthly_import_limit = EXCLUDED.monthly_import_limit;

GRANT SELECT ON public.billing_plans TO mcp_connector;

CREATE TABLE IF NOT EXISTS public.company_subscriptions (
  org_id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL REFERENCES public.billing_plans(plan_id) DEFAULT 'free',
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'cancelled')),
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  last_event_created_at BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON public.company_subscriptions TO mcp_connector;

ALTER TABLE public.company_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_subscriptions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.company_subscriptions;
CREATE POLICY tenant_isolation ON public.company_subscriptions
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

CREATE TABLE IF NOT EXISTS public.stripe_checkout_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  plan_id TEXT NOT NULL REFERENCES public.billing_plans(plan_id),
  created_by_user_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'expired')),
  checkout_url TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_stripe_checkout_org
  ON public.stripe_checkout_sessions (org_id, created_at DESC);

GRANT SELECT, INSERT, UPDATE ON public.stripe_checkout_sessions TO mcp_connector;

ALTER TABLE public.stripe_checkout_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_checkout_sessions FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.stripe_checkout_sessions;
CREATE POLICY tenant_isolation ON public.stripe_checkout_sessions
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

CREATE TABLE IF NOT EXISTS public.stripe_webhook_events (
  event_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  stripe_created_at BIGINT NOT NULL,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT ON public.stripe_webhook_events TO mcp_connector;

ALTER TABLE public.stripe_webhook_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stripe_webhook_events FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.stripe_webhook_events;
CREATE POLICY tenant_isolation ON public.stripe_webhook_events
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

-- Narrow webhook resolver bypassing RLS ONLY to map a verified Stripe Checkout
-- session ID or subscription ID to its stored (org_id, plan_id) before opening
-- a tenant-scoped transaction with set_config('app.tenant_id', ...).
CREATE OR REPLACE FUNCTION public.resolve_stripe_webhook_target(
  p_session_id TEXT DEFAULT NULL,
  p_subscription_id TEXT DEFAULT NULL
)
RETURNS TABLE (org_id TEXT, plan_id TEXT)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT cs.org_id, cs.plan_id
  FROM public.stripe_checkout_sessions cs
  WHERE p_session_id IS NOT NULL AND cs.session_id = p_session_id
  UNION ALL
  SELECT sub.org_id, sub.plan_id
  FROM public.company_subscriptions sub
  WHERE p_subscription_id IS NOT NULL AND sub.stripe_subscription_id = p_subscription_id
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION public.resolve_stripe_webhook_target(TEXT, TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_stripe_webhook_target(TEXT, TEXT) TO mcp_connector;
