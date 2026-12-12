# Step 19 Notes — Intent-Driven Sales Dashboard (`learn-mcp-step-19`)

## Deployment & Endpoints

- **Worker URL:** `https://learn-mcp-step-19.otc-usman.workers.dev`
- **MCP Endpoint:** `https://learn-mcp-step-19.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-19.otc-usman.workers.dev/health` (exposes all 5 widget URIs)
- **OAuth Metadata:** `https://learn-mcp-step-19.otc-usman.workers.dev/.well-known/oauth-authorization-server`
- **Dashboard Eval Matrix (`20` Prompts):** `evals/dashboard-results.md` (`evals/dashboard-prompts.json`, `npm run eval:dashboard`)

## Intent-Driven Dashboard Architecture

1. **Composable Widget Library (`widgets/src/components.tsx`, `KpiCard.tsx`, `SalesChart.tsx`, `OrdersTable.tsx`, `OrderForm.tsx`, `TaskStatus.tsx`):**
   - Extracted shared `WidgetCard`, `MetricTile`, `MetricGrid`, `StatusBadge`, and `formatMoney` components using CSS theme variables (`src/styles.css`) and standard `@modelcontextprotocol/ext-apps` host synchronization.
   - Added a 5th interactive widget: `ui://stockroom/kpi-card.html` (**Executive Sales & Workspace Pulse**), rendering KPI totals alongside Queue CSV import batches, Workflow report runs, and the signed-in user's Durable Object draft with quick cross-widget navigation actions.
   - Rendered every outsider/tenant string strictly as React JSX text nodes (never raw HTML) so `<script>` strings in customer/product names stay inert.
2. **Multi-Source Intent Tooling (`src/tools/dashboard.ts` + `skills/monthly-sales-review/SKILL.md`):**
   - Registered `get_dashboard_overview` (`sales:read`, `readOnlyHint: true`) linking `ui://stockroom/kpi-card.html`. It pre-aggregates Neon sales metrics, pending count, top customer, Queue `public.imports`, Workflow `public.reports`, and `UserState` DO draft state inside `ctx.orgId` without bloating chat context.
   - Updated the `monthly-sales-review` skill with a 10-intent mapping matrix mapping user intents cleanly across all 5 approved widgets and analytics/policy/action tools.
3. **20-Prompt Dashboard Evaluation (`evals/dashboard-prompts.json`, `evals/dashboard-eval.ts`):**
   - Tested all 20 prompts against registered tools, valid `ui://` widgets, and cross-tenant isolation rules in `test/dashboard.test.ts` + `npm run eval:dashboard`.

## Verification

- Built all 5 single-file MCP App widget bundles (`tsx widgets/build-widgets.ts`).
- Created Step 19 resources (`learn-mcp-step-19-auth` D1 `7a33a162-0f2a-4139-bff8-31c820eb5150`, KV `9e8207cd818044f7b8c403b8fc1dfe5b`, Queues/DLQs, and Hyperdrive bindings) and applied local + remote D1 migrations (`0001_better_auth.sql`, `0002_tenants.sql`).
- Ran `wrangler types` and `tsc --noEmit` — zero TypeScript errors.
- Ran `bash scripts/check-architecture.sh` — all 6 architecture boundary checks passed.
- Ran `vitest run` across all 7 test files (`test/dashboard.test.ts`, `test/release.test.ts`, `test/unit.test.ts`, `test/integration.test.ts`, `test/security.test.ts`, `test/events.test.ts`, `test/tasks.test.ts` — 30/30 tests passed) inside `@cloudflare/vitest-plugin` runtime.
- Ran `tsx evals/dashboard-eval.ts` — 20/20 dashboard prompts mapped cleanly across the 5 approved widgets and analytics/policy tools.
- Uploaded `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET`, deployed `learn-mcp-step-19`, and verified `GET /health` (`ok: true`, all 5 widget URIs, `hyperdriveSharedBound: true`, `hyperdriveEnterpriseBound: true`), `GET /.well-known/oauth-authorization-server`, and unauthenticated `POST /mcp` (`401`).

## Where Generative UI Helped vs Where Fixed UI Is Better

- **Where Generative UI shines:** Managers can ask natural executive questions ("how did we do last quarter?", "show pending imports and my active draft") and immediately receive the matching KPI card, chart, or filtered table without learning tabs or filter menus. Composing from a bounded library of 5 audited React widgets prevents unsafe open-ended HTML generation.
- **Where fixed UI is better:** High-frequency, repetitive operational workflows (like rapidly scanning 200 sequential order rows, editing bulk spreadsheet cells, or strict multi-field data entry with instant keyboard tabbing) are faster and more predictable inside a dedicated full-screen fixed web app than a turn-by-turn conversational canvas.

## Screenshots

- Claude (multi-widget `get_dashboard_overview` Executive KPI Pulse + `UserState` draft + `SalesChart`): `claude.png`
- Claude (composed `SalesChart` + filtered `OrdersTable` `1 shown` `$720.00`): `claude-chart-orders.png`
- Claude connector overview (`https://learn-mcp-step-19.otc-usman.workers.dev/mcp`, 35 tools): `claude-connector.png`
- ChatGPT (multi-widget `get_dashboard_overview` KPI Pulse + pending `OrdersTable` in one turn): `chatgpt.png`
- ChatGPT (`SalesChart` widget + 2026 Sales & Operations Review narrative): `chatgpt-sales-chart.png`
- ChatGPT (filtered `OrdersTable` pending `ord_1012` Faisalabad Wholesale): `chatgpt-orders-table.png`
- ChatGPT plugin details (`step-19`, `companya@mail.com`): `chatgpt-connector.png`

## Reflection

- **What I learned:** Intent-driven Generative UI works best as *composition from approved parts*: well-described, tenant-scoped React widgets plus pre-aggregated tool payloads and skills keep screens fast, safe, and portable across Claude and ChatGPT.
- **What was hard and how I got past it:** Ensuring the dashboard stayed multi-source (Neon + Durable Objects + Queues + Workflows) while hitting every architecture boundary (`check-architecture.sh`) meant aggregating cleanly on the server inside `get_dashboard_overview` and verifying React text-only rendering against XSS payloads in Workers runtime tests.
- **What I will learn next on my own:** Monetizing Stockroom's MCP server with Stripe subscription tiers, usage limits, and directory readiness in Step 20.
