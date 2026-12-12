# Release Checklist (`learn-mcp-step-18`)

Production release and rollback playbook for Stockroom's MCP server across **dev**, **staging**, and **production**.

---

## 1. Environments & Resource Isolation (`wrangler.jsonc`)

| Environment | Worker Name | `ENV_NAME` | Base URL / Route | Deploy Script | Rollback Script |
| --- | --- | --- | --- | --- | --- |
| **dev (step worker)** | `learn-mcp-step-18` | `dev` | `https://learn-mcp-step-18.otc-usman.workers.dev` | `npm run deploy` | `npm run rollback` |
| **staging** | `learn-mcp-step-18-staging` | `staging` | `https://learn-mcp-step-18-staging.otc-usman.workers.dev` | `npm run deploy:staging` | `npm run rollback:staging` |
| **production** | `learn-mcp-step-18-prod` | `production` | Custom domain (`mcp.stockroom.example.com`) or workers.dev | `npm run deploy:production` | `npm run rollback:production` |

Each environment binds its **own** resources so staging traffic, test jobs, or migrations never cross into production:
- **D1 auth database:** `learn-mcp-step-18-auth` (dev), `learn-mcp-step-18-staging-auth` (staging), `learn-mcp-step-18-prod-auth` (production)
- **Workers KV:** dedicated `TENANT_SETTINGS` namespace per environment
- **Neon branches + Hyperdrive:** separate Neon branch (`step-18-staging` vs `step-18-prod`) + separate `HYPERDRIVE_SHARED` / `HYPERDRIVE_ENTERPRISE` configs per environment
- **Queues & DLQs:** prefixed per environment (`learn-mcp-step-18-*-order-imports` and `-events`) so consumers never compete across environments
- **Durable Objects & Workflows:** `UserState` per Worker + `generate-sales-report-step-18[-staging|-prod]`

> Free-tier note: Cloudflare's free D1 quota allows 10 databases per account and Neon's free tier limits concurrent branches. Provision `env.staging` / `env.production` IDs after archiving/deleting older graded steps or on a dedicated Cloudflare/Neon account (`docs/costs-and-cleanup.md`).

---

## 2. Custom Domain Setup (Production)

When deploying for a real client domain on Cloudflare DNS:
1. Ensure your apex domain (e.g. `stockroom.example.com`) is active in your Cloudflare account.
2. Uncomment the `routes` block under `env.production` in `wrangler.jsonc`:
   `{ "pattern": "mcp.stockroom.example.com", "custom_domain": true }`
3. Update `env.production.vars.BETTER_AUTH_URL` to `https://mcp.stockroom.example.com`.
4. Confirm OAuth client metadata and client callback allowlists (`claude.ai`, Claude Desktop, ChatGPT) point to `https://mcp.stockroom.example.com/mcp`.
5. Redeploy with `npm run deploy:production` and verify `GET https://mcp.stockroom.example.com/health` returns `"environment":"production"`.

---

## 3. Secrets Per Environment

Set secrets separately per environment (never reuse dev secrets in production, never store secrets in `wrangler.jsonc` or git):
- `BETTER_AUTH_SECRET` (`wrangler secret put BETTER_AUTH_SECRET --env staging|production`)
- `REQUEST_STATE_HMAC_SECRET` (`wrangler secret put REQUEST_STATE_HMAC_SECRET --env staging|production`)
- `CONNECTOR_ROLE_PASSWORD` (per-env least-privilege Postgres `mcp_connector` password inside each Hyperdrive connection string)
- `ANTHROPIC_API_KEY` (CI/eval runner secret only, for staging eval gates)

---

## 4. Pre-Release & Versioning Gate

1. Bump semantic version in `package.json`, `src/server.ts`, and `CHANGELOG` notes (follow `vMAJOR.MINOR.PATCH`).
2. Run full local verification before pushing:
   - `npm run typecheck` (`build:widgets` + `wrangler types` + `tsc`)
   - `npm run arch:check` (`scripts/check-architecture.sh`)
   - `npm test` (Workers runtime unit + integration + security + events + tasks + release tests)
3. Push PR -> verify GitHub Actions `verify` job passes.
4. Merge to `main` -> CI deploys `staging` and runs `npm run evals` with `EVAL_MIN_PASS_RATE=0.90` (blocks production deploy on tool-selection regressions).
5. Complete [CROSS-CLIENT-TEST-PLAN.md](CROSS-CLIENT-TEST-PLAN.md) against the live server across **claude.ai**, **Claude Desktop**, and **ChatGPT**.
6. Approve the `production` GitHub Environment deployment gate.

---

## 5. Gradual Rollout, Telemetry Watch & Rollback Practice

### Gradual Rollout (Wrangler Versions)
- Upload candidate version without shifting 100% traffic: `npx wrangler versions upload`
- Split traffic cleanly (e.g., 10% canary): `npx wrangler versions deploy <version-id>@10 <stable-version-id>@90`
- Monitor `observability` Logs & Traces in Cloudflare Dashboard (`outcome`, `durationMs`, HTTP 5xx, DLQ depth, `db.tenant_tx` latency) for 15+ minutes before promoting 100%.

### Fast Rollback
1. Inspect recent versions: `npx wrangler versions list`
2. Roll back immediately to the previous known-good version:
   - Dev / step Worker: `npm run rollback` (`wrangler rollback --yes`)
   - Staging: `npm run rollback:staging`
   - Production: `npm run rollback:production`
3. Verify `GET /health` and re-run a read-only `list_orders` / `OrdersTable` check in Claude and ChatGPT to confirm restoration.
4. Note for schema changes: always use **expand-and-contract** Postgres migrations so rolling back Worker code never breaks active queries against Neon.
