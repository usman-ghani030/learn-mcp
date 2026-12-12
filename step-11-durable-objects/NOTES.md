# Step 11: Per-User State with Durable Objects — Verification & Design Notes

## 1. Deployed Server & Endpoints
- **Worker Name:** `learn-mcp-step-11`
- **Production Endpoint:** `https://learn-mcp-step-11.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-11.otc-usman.workers.dev/health`
- **Cloudflare Bindings:**
  - Durable Object: `USER_STATE` -> `UserState` (SQLite-backed Durable Object class, migration `v1` in `wrangler.jsonc`)
  - Auth DB: D1 `learn-mcp-step-11-auth`
  - Settings Cache: KV `learn-mcp-step-11-settings`
  - Business DB: Neon Postgres (`step-11` branch + Hyperdrive) + Workers AI (`AI`)

## 2. Architecture: Stateless `/mcp` Handler + Per-User `UserState`
- **Stateless MCP endpoint (`/mcp`):** `createMcpHandler` stays completely stateless (`src/index.ts`), so MCP sessions never live inside Worker memory or lock onto a single Worker instance.
- **How `UserState` differs from legacy `McpAgent`:** `McpAgent` binds one Durable Object per MCP session protocol stream; here, `/mcp` creates a fresh stateless `McpServer` per request, while `UserState` stores only strongly consistent per-user application state (`draft` order + `20`/min sliding-window write count) keyed cleanly by verified `(orgId, userId)`.
- **Tenant & user isolation (`org:<orgId>:user:<userId>`):** `getUserStateStub` calls `tenantUserObjectName(ctx)` (`src/tenant/context.ts`), built exclusively from the verified OAuth JWT claims and live D1 membership row—never from tool arguments. Two users sharing the same `userId` in different companies always route to separate Durable Object instances.

## 3. Draft Order Tools & Idempotent Failure Handling
- **`add_to_draft`** (`readOnlyHint: false`): Adds or merges line items and customer/date metadata into `UserState`, resetting the 24-hour inactivity alarm.
- **`view_draft`** (`readOnlyHint: true`): Inspects the current draft without consuming write rate-limit quota.
- **`clear_draft`** (`destructiveHint: true`): Discards the stored draft and cancels the pending cleanup alarm.
- **`submit_draft`** (`readOnlyHint: false`): Reads the draft, writes the order permanently to Neon Postgres inside `routeForTenant` + `createOrder`, and clears `UserState` **only after** Neon succeeds—so database errors keep the draft intact for retry.

## 4. Exact Per-User Write Rate Limit (`20` / minute) & Alarm Cleanup
- **Single-point enforcement (`enforceWriteRateLimit` in `src/tools/shared.ts`):** Invoked at the start of every write tool (`add_to_draft`, `clear_draft`, `submit_draft`, `create_order`, `add_policy_document`, `update_company_settings`, `invite_member`, `remove_member`, `update_company_playbook`).
- **Recoverable 429 error (`RateLimitError`):** When 20 calls occur within 60 seconds, the tool returns an explicit message containing the limit (`20/20`), remaining wait seconds, ISO reset timestamp, and guidance not to retry immediately.
- **24-hour alarm cleanup (`UserState.alarm`):** When no requests arrive for 24 hours, Cloudflare keeps the Durable Object hibernated at zero compute cost, wakes it briefly at the alarm timestamp to delete stale `draft` storage, and puts it back to sleep.

## 5. Automated Tests (`test/durable-objects.test.ts`)
- Verifies `/health` reports `durableObjectBound: true` and unauthenticated `/mcp` returns `401`.
- Proves same-`userId` cross-company isolation (`org:org_alpha:user:shared_user` vs `org:org_beta:user:shared_user`).
- Exercises multi-turn `add_to_draft` accumulation, Neon failure retention, and successful `submit_draft` clearing.
- Fires **22 truly simultaneous `Promise.all` calls**: 20 succeed and 2 fail cleanly with `429` + reset time, while `view_draft` continues working.
- Executes `UserState` `alarm()` to confirm expired draft cleanup.

## 6. Live Client Verification
- **Claude (`claude.png`, `claude-2.png`):**
  - Connected `https://learn-mcp-step-11.otc-usman.workers.dev/mcp` as **Otc-usman MCP**; UI lists interactive `submit_draft`, read-only `view_draft`, and write/delete tools `add_to_draft` and `clear_draft`.
  - Signed into `company a's Company`, loaded the seeded order table (`ord_1012`..`ord_1008`, 5 shown, `$2,139.00`), and confirmed `add_to_draft` refuses to invent guessed IDs unless exact `productId` / `customerId` values are returned.
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`):**
  - Connected **step-11** plugin as `companyb@email.com` (`https://learn-mcp-step-11.otc-usman.workers.dev/mcp`).
  - Signed into `company b's Company`, rendered the interactive Orders Table widget across 12 seeded orders (`$6,319.00`), and exercised the multi-turn draft lookup workflow.
- **Automated DO Verification:** All `UserState` draft persistence, simultaneous 20/min write rate-limit enforcement, same-`userId` cross-company isolation, and 24-hour alarm cleanup are verified directly in the Cloudflare Workers runtime via `test/durable-objects.test.ts` (`5/5` passed).

## 7. Reflection (Step 11)
- **What I built and learned:** I kept `/mcp` stateless via `createMcpHandler` and built a SQLite-backed `UserState` Durable Object keyed solely by `org:<orgId>:user:<userId>` (`tenantUserObjectName`) to hold multi-turn draft orders, enforce an exact 20/minute per-user sliding-window write rate limit, and schedule 24-hour inactivity alarms.
- **What was hard and how I got past it:** When two Hyperdrive configs were created with Wrangler's default binding name, `HYPERDRIVE` pointed only to the enterprise database so shared-tier companies saw 0 rows; binding both `HYPERDRIVE_SHARED` and `HYPERDRIVE_ENTERPRISE` explicitly in `wrangler.jsonc` routed each company to its own Neon database cleanly.
- **What I will learn next on my own:** How to offload large multi-row CSV imports onto Cloudflare Queues in Step 12 with tenant envelopes, idempotent Neon writes, and a dead-letter queue consumer.
