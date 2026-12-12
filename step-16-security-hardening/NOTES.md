# Step 16 Notes — Security Hardening for MCP Servers (`learn-mcp-step-16`)

## Deployment & Endpoints

- **Worker URL:** `https://learn-mcp-step-16.otc-usman.workers.dev`
- **MCP Endpoint:** `https://learn-mcp-step-16.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-16.otc-usman.workers.dev/health` (`securityHardened: true`)
- **OAuth Metadata:** `https://learn-mcp-step-16.otc-usman.workers.dev/.well-known/oauth-authorization-server`
- **Threat Model & Proof Matrix:** `SECURITY.md`

## What I Hardened

1. **Token Issuer, Audience, Expiry & No Passthrough (`src/security/token-guard.ts`, `src/security/secrets.ts`, `src/index.ts`):**
   - Verified `iss`, `aud` (must match `${BETTER_AUTH_URL}/mcp`), `exp`, and `sub` on every `/mcp` call, rejecting cross-service tokens with `401 invalid_token`.
   - Zero downstream token passthrough (`authInfo.token: ""` and `buildDownstreamHeaders` rejects `Authorization` / `Cookie`).
2. **Per-Tool OAuth Scopes + DB Roles (`requireScopes` + `requireAdminRole`):**
   - Read tools require `sales:read` and write/destructive tools require `sales:write` via MCP SDK v2 `requireScopes(...)` (emitting RFC 6750 `403 insufficient_scope` when missing).
   - Database role checks (`admin` vs `member` vs revoked) remain enforced separately from D1 in `resolveTenantContext` and `resolveConsumerAuthority`.
3. **Destructive Action Confirmation (`src/security/confirmation.ts`, `src/tools/cancel-order.ts`, `src/tools/draft.ts`, `src/tools/company.ts`, `src/tools/imports.ts`):**
   - Added `cancel_order` and hardened `clear_draft`, `remove_member`, and `bulk_import_orders` (`replacePendingOrders: true`) using MCP SDK v2 `createRequestStateCodec` (`REQUEST_STATE_HMAC_SECRET`) + `inputRequired` elicitation and a sealed two-call `confirmationToken` fallback bound to `(orgId, userId, method, clientId)` and exact `argsDigest`.
4. **Runtime Authority, Injection Defense & Audit Logging (`src/security/untrusted.ts`, `src/security/audit.ts`, `db/migrations/015_audit_log.sql`):**
   - Background Queue imports refuse both removed members and admins demoted to `member` mid-run (`requiredRole`).
   - Outsider-controlled text is wrapped with `[UNTRUSTED_DATA_...]` delimiters, secrets/connection strings are scrubbed with `redactSecrets`, and `list_security_audit_logs` exposes redacted per-company audit records (`public.security_audit_logs` under forced RLS).

## Verification

- Built widget bundles (`tsx widgets/build-widgets.ts`).
- Applied local and remote D1 migrations (`0001_better_auth.sql`, `0002_tenants.sql`) on `learn-mcp-step-16-auth`.
- Applied Neon migration `db/migrations/015_audit_log.sql` (`public.security_audit_logs`) on the `step-16` Neon branch and seeded `org_d90a4c237f3f` (`company a's Company`, 12 orders).
- Ran `wrangler types` and `tsc --noEmit` — zero TypeScript errors.
- Ran `vitest run` (`test/security.test.ts`, `test/events.test.ts`, `test/tasks.test.ts`, 17/17 tests passed) in `@cloudflare/vitest-plugin` Workers runtime.
- Verified live `GET /health` (`securityHardened: true`, `hyperdriveSharedBound: true`, `hyperdriveEnterpriseBound: true`), `GET /.well-known/oauth-authorization-server`, and unauthenticated `POST /mcp` (`401`).

## Screenshots

- Claude (`OrdersTable` initial list): `claude.png`
- Claude (`cancel_order` on `ord_1011` via connector elicitation): `claude-cancel-order.png`
- Claude (`OrdersTable` confirming `ord_1011` cancelled): `claude-orders-updated.png`
- Claude connector overview (`https://learn-mcp-step-16.otc-usman.workers.dev/mcp`, 34 tools): `claude-connector.png`
- ChatGPT (`OrdersTable` initial list): `chatgpt.png`
- ChatGPT (two-call confirmation gate refusing unconfirmed `cancel_order` with `ord_1011` challenge): `chatgpt-confirmation-required.png`
- ChatGPT (second call with confirmed phrase `ord_1011` + idempotent status report): `chatgpt-confirmed.png`
- ChatGPT (`OrdersTable` confirming `ord_1011` cancelled): `chatgpt-orders-updated.png`
- ChatGPT plugin details (`step-16`, `companya@mail.com`): `chatgpt-connector.png`

> Note on cross-client confirmation behaviour observed during testing: ChatGPT triggered the two-call fallback gate (`chatgpt-confirmation-required.png`) and verified `ord_1011` explicitly before confirming, whereas Claude (`Sonnet 5.5`) completed `cancel_order` on the first turn without pausing for a typed phrase (`claude-cancel-order.png`), underscoring the importance of logging every destructive action in `security_audit_logs` and explicitly comparing elicitation behavior across clients.

## Reflection

- **What I learned:** Relying on the model or UI to check permissions or confirm deletions fails under prompt injection or direct JSON-RPC calls, so sealing confirmations with `createRequestStateCodec`, verifying token audience, and enforcing scope + DB role checks on the server turns every guard into deterministic code.
- **What was hard and how I got past it:** Supporting clients with and without MCP 2026-07-28 MRTR elicitation meant wiring `createRequestStateCodec` once inside `enforceDestructiveConfirmation` so both `inputRequired` retries and two-call `confirmationToken` fallbacks share the same HMAC key, 300s expiry, user/org binding, and argument digest check.
- **What I will learn next on my own:** Writing automated behavioral evals through the Claude API and shipping structured observability in Step 17.
