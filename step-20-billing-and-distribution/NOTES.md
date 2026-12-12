# Step 20 Notes — Billing & Distribution (`learn-mcp-step-20`)

## Deployment & Endpoints

- **Worker URL:** `https://learn-mcp-step-20.otc-usman.workers.dev`
- **MCP Endpoint:** `https://learn-mcp-step-20.otc-usman.workers.dev/mcp`
- **Stripe Webhook Endpoint:** `https://learn-mcp-step-20.otc-usman.workers.dev/webhooks/stripe`
- **Health Check:** `https://learn-mcp-step-20.otc-usman.workers.dev/health` (`billingEnabled: true`, all 6 widgets)
- **OAuth Metadata:** `https://learn-mcp-step-20.otc-usman.workers.dev/.well-known/oauth-authorization-server`
- **Directory & Submission Pack:** `DISTRIBUTION.md`

## Billing & Directory Architecture

1. **Three Plans & Forced-RLS Billing Tables (`db/migrations/016_billing.sql`, `src/billing/plans.ts`):**
   - Defined `free` (`$0/mo`, `100` calls), `pro` (`$29/mo`, `1,000` calls), and `team` (`$99/mo`, `5,000` calls) in `public.billing_plans`.
   - Added `public.company_subscriptions`, `public.stripe_checkout_sessions`, and `public.stripe_webhook_events` under `ENABLE` + `FORCE ROW LEVEL SECURITY` scoped by `org_id = current_setting('app.tenant_id', true)`.
   - Added narrow `SECURITY DEFINER` function `public.resolve_stripe_webhook_target(p_session_id, p_subscription_id)` returning only `(org_id, plan_id)` so webhooks identify the tenant strictly from stored Checkout/subscription records rather than spoofable Stripe metadata.
2. **Strongly Consistent Per-Company Metering (`src/durable-objects/company-billing.ts`, `src/billing/guard.ts`):**
   - `CompanyBilling` Durable Object (`org:<orgId>`, bound via `getCompanyBillingStub` in `src/durable-objects/user-state.ts`) serializes monthly quota checks and increments atomically per company.
   - Wrapped every non-exempt MCP tool in `src/server.ts` (`enforceBillingOnServerTools`) while keeping `get_my_plan`, `request_plan_upgrade`, and `list_my_companies` accessible when quota is exhausted.
   - Queue consumers (`src/queues/order-import-consumer.ts`) and Workflow tasks/approvals (`src/workflows/sales-report.ts`) re-verify `verifySubscriptionActiveAtRuntime` before committing work so cancellations stop queued jobs.
3. **Stripe Test Mode, External Checkout & Compliance (`src/billing/stripe.ts`, `src/tools/billing.ts`, `widgets/src/PlanStatus.tsx`, `DISTRIBUTION.md`):**
   - `request_plan_upgrade` (owner/admin only) creates server-tracked test-mode Stripe Checkout sessions and directs payment outside chat via MCP `inputRequired.elicitUrl` (or clickable link fallback), never collecting payment cards in-chat.
   - `POST /webhooks/stripe` verifies `Stripe-Signature` HMAC-SHA256 (`<= 300s`), deduplicates `event.id`, rejects out-of-order `event.created` timestamps, and updates both Neon and `CompanyBilling`.
   - `CHATGPT_LISTING_MODE=true` preserves usage limits while hiding upgrade prompts and Checkout links per OpenAI section 5.1 guidelines.

## Verification

- Built all 6 MCP App widgets (`kpi-card`, `orders-table`, `sales-chart`, `order-form`, `task-status`, `plan-status`) via `tsx widgets/build-widgets.ts`.
- Applied Neon migration `016_billing.sql` and local + remote D1 migrations on `learn-mcp-step-20-auth` (`d610c36d-ebf3-4fb9-8b0f-ad1e7ed0e1ad`).
- Ran `wrangler types`, `tsc --noEmit`, `bash scripts/check-architecture.sh`, and all 8 Vitest Workers runtime test suites (`35/35` tests passed across `test/billing.test.ts`, `test/dashboard.test.ts`, `test/release.test.ts`, `test/unit.test.ts`, `test/integration.test.ts`, `test/security.test.ts`, `test/events.test.ts`, and `test/tasks.test.ts`).
- Verified live `learn-mcp-step-20` deployment endpoints (`/health`, `/.well-known/oauth-authorization-server`, unauthenticated `/mcp` returning `401`).

## Screenshots

- Claude (`get_my_plan` Plan & Monthly Usage widget on Free Starter `0 / 100` with Stripe upgrade actions): `claude.png`
- Claude (`request_plan_upgrade` returning external Stripe Checkout session link outside chat): `claude-upgrade-link.png`
- Claude connector overview (`https://learn-mcp-step-20.otc-usman.workers.dev/mcp`, 37 tools): `claude-connector.png`
- ChatGPT (`get_my_plan` Plan & Monthly Usage widget): `chatgpt.png`
- ChatGPT (multi-widget `get_dashboard_overview` + `get_my_plan` showing usage meter increment to `1 / 100`): `chatgpt-quota-increment.png`
- ChatGPT (KPI overview & updated subscription usage summary): `chatgpt-kpi-usage-summary.png`
- ChatGPT plugin details (`step-20`, `companya@mail.com`): `chatgpt-connector.png`

## Reflection

- **What I learned:** Monetizing an MCP server means metering and plan enforcement belong in strongly consistent server code (`CompanyBilling` DO per company + RLS tables), while Checkout belongs on Stripe's page via URL elicitation and webhooks verified strictly against stored session records.
- **What was hard and how I got past it:** Supporting Stripe webhooks against forced-RLS Postgres tables without leaking tenant lookup paths required pairing a narrow `SECURITY DEFINER` resolver with `routeForTenant`, idempotent `stripe_webhook_events` tracking, and `event.created` monotonic ordering.
- **What I will learn next on my own:** Building Stockroom Inventory from scratch as a clean client-ready capstone product in Step 21.
