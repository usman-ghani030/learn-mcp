https://learn-mcp-step-07.otc-usman.workers.dev/mcp

# Step 07: Multi-Tenant MCP Servers and Databases

- **Worker name:** `learn-mcp-step-07`
- **Hosted URL:** https://learn-mcp-step-07.otc-usman.workers.dev
- **Health endpoint:** https://learn-mcp-step-07.otc-usman.workers.dev/health
- **MCP endpoint:** https://learn-mcp-step-07.otc-usman.workers.dev/mcp
- **Auth DB (D1):** `learn-mcp-step-07-auth` (`0a0757d7-fe62-4cd5-a768-483b80529d8b`)
- **KV Cache (`TENANT_SETTINGS`):** `38d02a85b2d348db936d724a28a36dc9` (keys always prefixed via `tenantKey(ctx, "settings")`)
- **Decision Record:** [TENANCY.md](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/TENANCY.md)

---

## 1. What Was Built

- **Verified `TenantContext` & Scope Primitives ([src/tenant/context.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/tenant/context.ts)):**
  - `resolveTenantContext` resolves `{ orgId, orgName, userId, role, tier, databaseBinding, requestId }` once per `/mcp` request from the verified Better Auth JWT + live D1 `member` & `tenants` tables (`403` immediately if removed; current role read live on every call).
  - Exports `tenantKey(ctx, ...parts)` (`org:<orgId>:...`), `tenantObjectName(ctx, suffix?)` (`org:<orgId>...`), `createTenantEnvelope(ctx, payload)`, and `requireAdminRole(ctx)`.
- **Tenant Router ([src/tenant/router.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/tenant/router.ts)):**
  - Shared-tier tenants route to `HYPERDRIVE_SHARED` / `DATABASE_URL` inside `BEGIN` + `set_config('app.tenant_id', $1, true)`.
  - Enterprise-tier tenants route to `HYPERDRIVE_ENTERPRISE` / `ENTERPRISE_DATABASE_URL` (or custom binding in D1 `tenants.database_binding`), refusing fallback to the shared database.
  - Multi-DB migration runner [db/migrate-all.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/db/migrate-all.ts) (`npm.cmd run db:migrate:all`) keeps shared and enterprise Postgres schemas in sync (`001`–`007`).
- **Company Settings, Lifecyle & Picker Fixes ([src/tools/company.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/tools/company.ts), [src/auth/better-auth.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/auth/better-auth.ts), [src/auth/pages.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/auth/pages.ts)):**
  - Added `list_my_companies` (instructs reconnect to switch), `get_company_settings` (KV-cached + Postgres RLS `tenant_settings`), admin-only `update_company_settings`, admin-only `invite_member`, and admin-only `remove_member`, plus `/accept-invitation` with strict email match.
  - Added tenant-scoped resources (`stockroom://company/settings`, `stockroom://orders/{orderId}`) in [src/resources/orders.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/resources/orders.ts) and prompt (`company_sales_brief`) in [src/prompts/sales-review.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-07-multi-tenancy/src/prompts/sales-review.ts).
  - Updated `session.create.before` to only auto-select an active organization for single-company users, and added `"Switch active company"` on `/consent` so multi-company users never skip `/select-company` or loop.

---

## 2. Commands

```powershell
Set-Location step-07-multi-tenancy
npm.cmd run db:migrate:all      # Runs SQL migrations 001-007 across shared + enterprise DBs
npm.cmd run typecheck           # wrangler types && tsc --noEmit
npm.cmd test                    # Cross-tenant isolation suite in workerd
npm.cmd run deploy              # Deploy learn-mcp-step-07
```

---

## 3. Verification Evidence & Practice

- **Deployed endpoint:** `https://learn-mcp-step-07.otc-usman.workers.dev/mcp` (D1 `learn-mcp-step-07-auth` + KV `TENANT_SETTINGS`, cross-tenant Vitest suite `4 passed (4)` in `workerd`).
- **Two companies in D1 ([d1-orgs.png](d1-orgs.png))**: Registered `karachi foods's Company` (`org_0edf6a80e166`) and `lahore traders's Company` (`org_9963634dda25`).
- **Claude ([claude.png](claude.png), [claude-2.png](claude-2.png))**: Connected `Otc-usman MCP` exposing all 10 tools (`list_my_companies`, `get_company_settings`, `update_company_settings`, `invite_member`, `remove_member`, `list_orders`, `get_sales_summary`, `create_order`, `describe_schema`, `answer_business_question`), signed in as `karachi foods's Company` (`org_0edf6a80e166`) on the enterprise tier, and verified zero fallback to the shared database (`"Enterprise tenant database binding (HYPERDRIVE_ENTERPRISE) is not configured. Refuse fallback to shared pool."`).
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png), [chatgpt-3.png](chatgpt-3.png))**: Connected `step-07` as `lahoretraders@mail.com` (`https://learn-mcp-step-07.otc-usman.workers.dev/mcp`), retrieved all 12 tenant-scoped orders for `usman ghani's Company` on the shared tier, and inspected `update_company_settings` parameters.

<!-- Answer all 10 questions in step-07-multi-tenancy/README.md before checking:
Practice: 1 ?, 2 ?, ...
-->

---

## 4. Reflection

- **What I learned:** Resolving `{ orgId, userId, role, tier }` once from the verified token + live D1 membership check and routing shared vs. enterprise tenants through `routeForTenant` guarantees tools never leak across tenants—and refusing to fall back from `enterprise` to `shared` prevents misconfiguration from ever mixing tenant data.
- **What was hard and how I got past it:** Keeping `session.create.before` from auto-selecting a single company when a user belongs to multiple companies, and enforcing verified-email invitation acceptance without email delivery; solved by leaving multi-company `activeOrganizationId` unset until `/select-company` and gating `/accept-invitation` on exact session email equality.
- **What I will learn next on my own:** Embeddings with Workers AI (`@cf/baai/bge-m3`), `pgvector` indexes under tenant RLS, and grounded search that cites or abstains in Step 08.
