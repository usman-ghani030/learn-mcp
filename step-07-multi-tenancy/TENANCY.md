# Step 07 Decision Record: Multi-Tenant Isolation & Architecture (`TENANCY.md`)

## 1. Isolation Models Compared

| Dimension | Shared Schema + Forced RLS (Pool) | Schema per Tenant (Bridge) | Dedicated Neon Database per Tenant (Silo) |
| --- | --- | --- | --- |
| **Isolation boundary** | Postgres `ENABLE` + `FORCE ROW LEVEL SECURITY` using transaction-local `app.tenant_id`, composite `(org_id, ...)` keys, and explicit `WHERE org_id = $1`. | Separate Postgres schemas (`org_abc.orders`) inside one database cluster. | Separate Neon database (or Neon project/branch) with its own Hyperdrive config (`HYPERDRIVE_ENTERPRISE`). |
| **Cost per new company** | Marginal (~$0) — rows live in the same tables and pool. | Low, but catalog bloat (`pg_class`, `pg_attribute`) climbs past hundreds of schemas. | Higher — dedicated compute/storage/Hyperdrive config per enterprise company. |
| **Schema migrations** | Run once against the shared database. | Must loop over every tenant schema (`N` migrations per release). | Automated via `npm run db:migrate:all` across shared + all registered enterprise databases. |
| **Noisy neighbours** | Shared pool & IOPS; requires per-company limits and moving heavy users out if needed. | Same underlying Postgres CPU/IOPS & connection pool. | Strong physical resource & pool isolation (`HYPERDRIVE_ENTERPRISE` separate pool). |
| **Backups & point-in-time recovery** | Single shared timeline; per-company restore requires logical filtering. | Complex selective restore by schema. | Clean independent Neon point-in-time restore per enterprise database. |
| **Enterprise compliance** | Good technical guardrails, harder to satisfy strict contractual "own DB" clauses. | Partial separation; still shares system catalogs and connections. | Meets strict data-residency, dedicated-DB, and per-tenant audit requirements. |

---

## 2. Decision for Stockroom

Stockroom adopts a **hybrid pool + silo model** hidden behind one [`routeForTenant`](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/tenant/router.ts) layer:

- **`shared` tier (default):** All standard distributors share one Neon database via `HYPERDRIVE_SHARED` with composite `(org_id, ...)` keys, `NOBYPASSRLS` role `mcp_connector`, forced Row-Level Security (`app.tenant_id` set per transaction), and Hyperdrive query caching disabled.
- **`enterprise` tier:** Large retailers requiring physical database isolation receive a dedicated entry in D1's `tenants` table (`tier = 'enterprise'`, `database_binding = 'HYPERDRIVE_ENTERPRISE'`), routing cleanly to their own Neon database running the exact same numbered migrations (`001`–`007`). **Enterprise tenants never fall back to the shared pool.**
- **Tier invisibility to tools:** MCP tools, resources, and prompts receive one unified [`TenantContext`](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/tenant/context.ts) resolved once per request and call `routeForTenant(...)` — tool handlers contain zero tier branching.

---

## 3. Data & Identity Touchpoint Inventory

| Surface | Tenant Source | Enforcement Mechanism |
| --- | --- | --- |
| **Better Auth OAuth Token & `/mcp` Guard** | Signed JWT `sub` + `org_id` verified against live D1 `member` + `tenants` | `resolveTenantContext` re-checks active D1 membership & current role on every `/mcp` call (`403` on removal). |
| **MCP Tools** (`list_orders`, `get_sales_summary`, `create_order`, `describe_schema`, `answer_business_question`, `list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`) | `ctx.orgId`, `ctx.userId`, `ctx.role` from verified token only | Zero tools accept `org_id` or `user_id` inputs; admin mutations require `requireAdminRole(ctx)` (`admin`/`owner`). |
| **MCP Resources** (`stockroom://company/settings`, `stockroom://orders/{orderId}`) | `ctx` closure inside `createServer` | Template `list` and `read` scope every query with `org_id = $1` inside `routeForTenant`; guessed cross-tenant IDs return `"Order not found."`. |
| **MCP Prompts** (`company_sales_brief`) | `ctx.orgName` from verified token | Never accepts company arguments; summarizes strictly within active workspace context. |
| **Workers KV (`TENANT_SETTINGS`)** | `tenantKey(ctx, "settings")` -> `org:<orgId>:settings` | Strictly prefixed by verified `ctx.orgId`; invalidated immediately inside `update_company_settings`. |
| **Future Stateful/Async Work** (Durable Objects, Queues, Workflows, Tasks, Events) | `tenantObjectName(ctx)` & `createTenantEnvelope(ctx, payload)` | Shared primitives guarantee Steps 11–15 carry verified `{ orgId, userId, requestId }`. |
| **Logs & Tool Errors** | `toSafeDatabaseMessage` | Strips connection strings, credentials, and raw cross-tenant existence hints. |

---

## 4. Invitation & Multi-Company Switching Design

- **No email delivery in Step 07:** `invite_member` writes pending Better Auth invitations into D1 inside the admin's `ctx.orgId` and returns an acceptance link (`/accept-invitation?id=<inviteId>`).
- **Verified email gate on `/accept-invitation`:** The server accepts an invitation **only** when the caller has an authenticated session on `/accept-invitation` whose email matches `invitation.email` (case-insensitive) — preventing anyone who intercepts an invite link from joining under a different email.
- **Company switching:** A verified MCP token is bound to one `org_id` for its entire lifetime. `list_my_companies` displays the caller's memberships and instructs them to reconnect to switch companies (never mutating active tenant inside a tool call). Multi-company sessions leave `activeOrganizationId` unset at login until chosen via `/select-company` (avoiding the auto-pick bug), and `/consent` exposes a one-click `"Switch company"` link.

---

## 5. Cross-Tenant Isolation Proof (`test/tenancy/`)

Run `npm.cmd test` inside `step-07-multi-tenancy/` to execute `test/tenancy/isolation.test.ts` and `test/server.test.ts` across two tenants (one `shared`, one `enterprise`):

- Tested attempts that are **verified to fail** cleanly:
  1. Company A requesting Company B's order by guessed ID (`stockroom://orders/...` resource URI and `answer_business_question` `order_details`) -> fails identically (`"Order not found."` / 0 rows).
  2. Guessing or crafting another company's KV key (`tenantKey` rejects `:` / empty segments; KV writes under `orgA` never collide with `orgB`).
  3. Calling admin tools (`update_company_settings`, `invite_member`, `remove_member`) as a non-admin (`member`) or after demoting an admin in D1 -> immediate `Forbidden (403)`.
  4. Calling `/mcp` after `remove_member` deletes the user's D1 `member` row -> immediate HTTP `403` before any tool executes.
  5. Query missing `WHERE org_id = $1` planted audit -> caught by `auditTenantQuerySql` + verified fail-closed under PostgreSQL `FORCE ROW LEVEL SECURITY`.
  6. Cross-tier failover guard -> `enterprise` tenant without dedicated binding throws `TenantDatabaseConfigurationError` rather than falling back to the `shared` pool.
