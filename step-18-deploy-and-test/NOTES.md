# Step 18 Notes — Deploying & Testing Across `claude.ai`, `Claude Desktop` & `ChatGPT` (`learn-mcp-step-18`)

## Deployment & Endpoints

- **Worker URL (step / dev):** `https://learn-mcp-step-18.otc-usman.workers.dev`
- **MCP Endpoint:** `https://learn-mcp-step-18.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-18.otc-usman.workers.dev/health` (`environment: "dev"`, `deploymentReady: true`, `observabilityEnabled: true`, `securityHardened: true`)
- **OAuth Metadata:** `https://learn-mcp-step-18.otc-usman.workers.dev/.well-known/oauth-authorization-server`
- **Release & Rollback Checklist:** `RELEASE-CHECKLIST.md`
- **Cross-Client Test Plan:** `CROSS-CLIENT-TEST-PLAN.md`
- **Project Defence Recording:** `<paste 5-minute recording link here after recording>`

## Multi-Environment & Release Architecture

1. **Isolated Wrangler Environments (`wrangler.jsonc`, `package.json`, `src/index.ts`):**
   - Configured three isolated deployment targets: default step Worker (`learn-mcp-step-18`, `ENV_NAME: "dev"`), `env.staging` (`learn-mcp-step-18-staging`, `ENV_NAME: "staging"`), and `env.production` (`learn-mcp-step-18-prod`, `ENV_NAME: "production"`, with a commented Cloudflare `custom_domain` route block ready to activate on a custom DNS zone).
   - Each environment binds dedicated D1, Workers KV, Durable Objects (`UserState`), Queues/DLQs, Workflows, and Hyperdrive bindings so staging traffic and queue consumers never collide with production or earlier graded steps.
   - Free-tier account note: `learn-mcp-step-18-auth` uses the 10th free D1 slot on the Cloudflare account, so `env.staging` and `env.production` document the exact resource placeholders and commands until older graded D1 databases are archived/cleaned up.
   - Added deploy and rollback scripts: `deploy`, `deploy:staging`, `deploy:production`, `versions`, `rollback`, `rollback:staging`, and `rollback:production`.
2. **Automated CI/CD Staging Gate + Manual Production Approval (`.github/workflows/ci.yml`, `evals/run-evals.ts`):**
   - Push and PR events run `npm run typecheck`, `npm run arch:check`, and `npm test` (`verify` job).
   - Merges to `main` deploy to `staging`, run `npm run evals` against `STAGING_MCP_URL` enforcing `EVAL_MIN_PASS_RATE=0.90` (blocking production on tool-selection regressions), and pause for a required reviewer on the `production` GitHub Environment before `deploy:production`.
3. **Cross-Client Verification & Rollback Practice (`CROSS-CLIENT-TEST-PLAN.md`, `RELEASE-CHECKLIST.md`):**
   - Standardized end-to-end checks for OAuth 2.1, widgets (`ext-apps`), semantic search (cite-or-abstain), skills, elicitation vs two-call fallback confirmation (`cancel_order`), Workflows/Tasks, and Workers Logs/Traces across `claude.ai`, `Claude Desktop`, and `ChatGPT`.
   - Practiced version inspection and rollback readiness with `wrangler versions list` and `wrangler rollback` workflow against `learn-mcp-step-18`.

## Verification

- Built single-file widget bundles (`tsx widgets/build-widgets.ts`).
- Applied local and remote D1 migrations (`0001_better_auth.sql`, `0002_tenants.sql`) on `learn-mcp-step-18-auth` (`289b022e-7248-409b-885d-84c6b0e68353`).
- Ran `wrangler types` and `tsc --noEmit` — zero TypeScript errors.
- Ran `bash scripts/check-architecture.sh` — all 6 architecture boundary checks passed.
- Ran `vitest run` (`test/unit.test.ts`, `test/integration.test.ts`, `test/security.test.ts`, `test/events.test.ts`, `test/tasks.test.ts`, `test/release.test.ts` — 6 test files, 27/27 tests passed) inside `@cloudflare/vitest-plugin` runtime.
- Deployed `learn-mcp-step-18` (Version `f025e2bd-da78-4b56-82fe-eb2895720118`), uploaded `BETTER_AUTH_SECRET` and `REQUEST_STATE_HMAC_SECRET`, verified `GET /health` (`ok: true`, `server: "learn-mcp-step-18"`, `environment: "dev"`, `deploymentReady: true`, `hyperdriveSharedBound: true`, `hyperdriveEnterpriseBound: true`), `GET /.well-known/oauth-authorization-server`, and unauthenticated `POST /mcp` (`401`).
- Practiced Cloudflare rollback: deployed candidate v2 (`10e443d0-7872-4d53-8635-25ed2d78e47c`), inspected `wrangler versions list`, and rolled 100% traffic back cleanly to `f025e2bd-da78-4b56-82fe-eb2895720118` via `wrangler rollback --yes`.

## Screenshots

- Claude (`OrdersTable` showing 10 orders, `$5,034.00`): `claude.png`
- Claude (`Sales Chart` showing `12 ORDERS`, `224 UNITS SOLD`, `$6,319.00` monthly breakdown): `claude-sales-chart.png`
- Claude connector overview (`https://learn-mcp-step-18.otc-usman.workers.dev/mcp`, 34 tools): `claude-connector.png`
- ChatGPT (`TaskStatus` widget showing `Sales Report Task · 2026 (12 mo)`, `rpt_da7b277f491d`, `100%` completed): `chatgpt.png`
- ChatGPT (initial `TaskStatus` queued state `10%`, `Working` before completion): `chatgpt-task-details.png`
- ChatGPT plugin details (`step-18`, `companya@mail.com`): `chatgpt-connector.png`

## Reflection

- **What I learned:** Moving from a working prototype to a client-ready connector means isolating staging vs production bindings cleanly, gating releases on both tests and evals, and treating `claude.ai`, `Claude Desktop`, and `ChatGPT` as distinct runtime targets with documented graceful degradations.
- **What was hard and how I got past it:** Keeping Queue consumers, Workflows, D1 bindings, and `ENV_NAME` separated across Wrangler environments (without breaking Cloudflare's top-level environment inheritance rules or Windows/free-tier D1 limits) took explicit per-environment config blocks and prefix-agnostic event queue routing in `src/index.ts`.
- **What I will learn next on my own:** Building the intent-driven Generative UI analytics workspace dashboard for Stockroom in Step 19.
