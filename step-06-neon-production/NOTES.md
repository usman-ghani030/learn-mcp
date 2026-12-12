https://learn-mcp-step-06.otc-usman.workers.dev/mcp

# Step 06: Production Data Tools on Neon — Hyperdrive, Writes, and Row-Level Security

- **Worker name:** `learn-mcp-step-06`
- **Hosted URL:** https://learn-mcp-step-06.otc-usman.workers.dev
- **Health endpoint:** https://learn-mcp-step-06.otc-usman.workers.dev/health
- **MCP endpoint:** https://learn-mcp-step-06.otc-usman.workers.dev/mcp
- **Auth DB (D1):** `learn-mcp-step-06-auth` (`4442a2e7-8c7f-4033-a204-f838f6ef46fb`)
- **Business DB & Pool:** Neon serverless Postgres (`step-06` production branch / `dev` branch) behind Cloudflare Hyperdrive (`--caching-disabled=true`), connecting as least-privilege role `mcp_connector`

---

## 1. Architecture & Why These Hardening Layers Exist

1. **Cloudflare Hyperdrive Pooling (`--caching-disabled=true`):**
   - Workers open short-lived connections per request; pooling through Hyperdrive reuses warm backend TLS connections to Neon instead of exhausting Postgres connection limits.
   - **Why Hyperdrive query caching must stay OFF:** Hyperdrive's query cache keys on query text rather than transaction-local GUCs (`app.tenant_id`). If caching were enabled, Company B running the same `SELECT ...` text as Company A could receive Company A's cached rows.
2. **Two Roles (Owner vs. `mcp_connector` with `NOBYPASSRLS`):**
   - The migration owner runs [db/migrate.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-06-neon-production/db/migrate.ts) and [db/seed-company.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-06-neon-production/db/seed-company.ts).
   - Migration [005_least_privilege_role.sql](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-06-neon-production/db/migrations/005_least_privilege_role.sql) creates `mcp_connector` directly in SQL with `LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE` (never via Neon Console, which grants `neon_superuser` / `BYPASSRLS`), revokes `CREATE` on `public`, blocks `staging` and `schema_migrations`, grants only `SELECT` on catalog/sales tables + `INSERT, UPDATE` on `orders`/`order_items`, and revokes `TRUNCATE` from both `mcp_connector` and the owner role.
3. **Forced Row-Level Security & One Company per Transaction (`forTenant`):**
   - Migration [006_rls.sql](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-06-neon-production/db/migrations/006_rls.sql) runs `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on all 5 tables (`categories`, `customers`, `products`, `orders`, `order_items`).
   - Policy `tenant_isolation` applies to all roles with both `USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))` and matching `WITH CHECK (...)` so queries without a transaction tenant fail closed (zero rows returned / writes denied).
   - Every MCP tool runs inside [`forTenant`](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-06-neon-production/src/db/client.ts), which opens a transaction, executes `SELECT set_config('app.tenant_id', $1, true)` from the verified Better Auth JWT + D1 membership check (`never` from arguments), runs queries, and commits (or rolls back on error).
4. **Closing the Remaining Gaps (Book Lesson 19.10):**
   - Composite `(org_id, ...)` PKs and FKs on every table.
   - Identical `"Customer not found."` / `"Product not found: ..."` errors whether IDs are absent or belong to another tenant.
   - No `SECURITY DEFINER` functions, no non-`security_invoker` views or materialized views accessible to `mcp_connector`, and no `TRUNCATE` permission.
   - Database error messages mapped through [`toSafeDatabaseMessage`](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-06-neon-production/src/db/client.ts) so connection strings, credentials, and row payloads stay out of errors and logs.

---

## 2. Production Tools

| Tool | Type | Highlights |
| --- | --- | --- |
| `list_orders` | Read-only | Filters (`customerId`, `productId`, `status`, `fromDate`, `toDate`) + keyset cursor pagination (`(order_date, order_id)`) keeping responses small |
| `get_sales_summary` | Read-only | Aggregated totals + grouped buckets by `month`, `product`, or `customer` |
| `create_order` | Atomic Write | Validates customer + active products, inserts header + lines in one transaction, snapshots `catalog_price_cents` into `unit_price_cents` |
| `describe_schema` | Read-only | Inspects `public` tables, columns, PKs, and FK targets inside `forTenant` |
| `answer_business_question` | Read-only | 10 fixed, parameterized analytics queries scoped to `caller.orgId` |

---

## 3. Data Matrix vs. Query Audit: Which Check Catches Which Planted Bug?

| Planted Bug | Caught By **Data Matrix Test**? | Caught By **Query Audit / BYPASSRLS Test**? | Why |
| --- | --- | --- | --- |
| **Bug 1:** Policy with `WITH CHECK (true)` | **Yes** (Matrix fails) | No | Company B can insert a row tagged `org_id = 'org_company_a'` directly when RLS permits it on writes. |
| **Bug 2:** Query executed outside `forTenant` (missing `set_config`) | **Yes** (Matrix fails) | No | With `app.tenant_id` unset, legitimate reads see 0 rows or stale/empty tenant state. |
| **Bug 3:** SQL query missing `WHERE org_id = $1` filter | **No** (RLS hides rows silently) | **Yes** (`auditTenantQuerySql` / BYPASSRLS run catches it) | Under forced RLS, Company B still sees 0 rows even if a query forgot `WHERE org_id = $1`, masking the defect until RLS is absent or misconfigured; static/BYPASSRLS query checks catch the missing predicate immediately. |

---

## 4. Setup & Verification Commands

```powershell
# 1. Run all Postgres migrations (001-006) on your step-06 / dev Neon branch as owner
Set-Location step-06-neon-production
npm.cmd run db:migrate

# 2. Set the least-privilege connector password (after setting CONNECTOR_ROLE_PASSWORD in .dev.vars)
npm.cmd run db:connector-role

# 3. Create Hyperdrive pointing at your step-06 Neon branch using mcp_connector & caching OFF
.\node_modules\.bin\wrangler.cmd hyperdrive create stockroom-step-06-hd `
  --connection-string="postgresql://mcp_connector:<PASSWORD>@<STEP_06_NEON_HOST>/neondb?sslmode=require" `
  --caching-disabled=true

# 4. Paste the returned Hyperdrive ID into wrangler.jsonc (uncomment "hyperdrive"), then redeploy
npm.cmd run deploy

# 5. Run full tests including live Data Matrix + rolbypassrls verification
$env:TEST_DATABASE_URL = "<OWNER_DEV_CONNECTION_STRING>"
$env:TEST_CONNECTOR_DATABASE_URL = "<CONNECTOR_DEV_CONNECTION_STRING>"
npm.cmd run typecheck
npm.cmd test
```

---

## 5. Verification Evidence & Practice

- **Deployed endpoint:** `https://learn-mcp-step-06.otc-usman.workers.dev/mcp` (D1 `learn-mcp-step-06-auth`, Hyperdrive `stockroom-step-06-hd` with query caching disabled, and `mcp_connector` + forced RLS).
- **Claude ([claude.png](claude.png), [claude-2.png](claude-2.png))**: Connected `Otc-usman MCP` (`Sign-in required`) exposing `answer_business_question`, `describe_schema`, `get_sales_summary`, `list_orders`, and `create_order`, and executed `get_sales_summary` returning live tenant totals (12 non-cancelled orders, 224 units, $6,319.00 across 11 monthly buckets).
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png))**: Connected `step6` via OAuth (`stockroom@mail.com`) and ran `sales summary` for `usman ghani's Company`, rendering the live 12-order / 224-unit / monthly performance summary.

<!-- Answer all 10 questions from step-06-neon-production/README.md before checking:
Practice: 1 ?, 2 ?, ...
-->

---

## 6. Reflection

- **What I learned:** Combining transaction-scoped `set_config('app.tenant_id', $1, true)` inside `forTenant`, `FORCE ROW LEVEL SECURITY`, a `NOBYPASSRLS` connector role, explicit `WHERE org_id = $1` predicates, and Hyperdrive with query caching disabled provides true defense-in-depth for multi-tenant Workers.
- **What was hard and how I got past it:** Setting up separate Neon `step-06` and `dev` branches, creating `mcp_connector` via SQL migration (`005_least_privilege_role.sql`), and ensuring `db:seed` sets `app.tenant_id` in transactions so `FORCE ROW LEVEL SECURITY` still allows owner seeding.
- **What I will learn next on my own:** Explicit tenant isolation models, dedicated-database routing for enterprise tiers, and cross-tenant helper verification in Step 07.
