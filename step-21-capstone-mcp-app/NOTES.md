# Step 21 Capstone Notes — Stockroom Inventory

- **Live Deployed Server:** `https://learn-mcp-step-21.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-21.otc-usman.workers.dev/health`
- **Product:** **Stockroom Inventory** — multi-tenant warehouse stock, supplier procurement, semantic terms RAG, and async cycle-count / valuation MCP App for warehouse teams and operations managers.

---

## 1. Architecture Diagram

```mermaid
flowchart LR
  C["Claude / ChatGPT"] -->|OAuth 2.1 + Streamable HTTP /mcp| W["Cloudflare Worker<br/>learn-mcp-step-21"]
  W --> BA["Better Auth D1<br/>learn-mcp-step-21-auth"]
  W --> KV["Workers KV<br/>TENANT_SETTINGS<br/>(suppliers 120s TTL)"]
  W --> DO["Durable Object<br/>UserState<br/>(PoDraft + 20/min limiter)"]
  W --> Q["Cloudflare Queue<br/>stock-imports + DLQ"]
  W --> WF["Cloudflare Workflow<br/>StockValuationWorkflow"]
  W --> AI["Workers AI<br/>bge-m3 1024d"]
  W --> HD["Hyperdrive Pool"]
  HD --> PG["Neon Postgres 3NF<br/>Forced RLS: org_id"]
  Q --> HD
  WF --> HD
```

---

## 2. Core & Extra Decisions (Justified With Fallbacks)

### Core Capabilities Implemented
1. **Normalized 3NF Relational Schema (`db/migrations/017_inventory_core.sql`):** `suppliers`, `inventory_items`, `stock_movements`, `purchase_orders`, `purchase_order_lines`, `supplier_policy_docs`, `supplier_policy_passages`, `inventory_imports`, and `inventory_valuations` — every tenant table enforces composite `(org_id, ...)` keys, `FORCE ROW LEVEL SECURITY`, and non-superuser `mcp_connector` access.
2. **Multi-tenant OAuth 2.1 Auth (`src/auth/`, `src/tenant/`):** Better Auth on D1 (`learn-mcp-step-21-auth`) with per-company membership check (`resolveTenantContext`) on every `/mcp` request.
3. **Intent-Driven Generative UI (`widgets/`):** 4 self-contained React widgets registered via `@modelcontextprotocol/ext-apps` (`get_inventory_dashboard` -> KPI Dashboard, `list_stock` -> Stock Table, `open_reorder_form` -> Reorder PO Form, `list_purchase_orders` -> Purchase Orders Card) plus structured text summaries when a text-only host calls them.
4. **Security Hardening (`SECURITY.md`):** HMAC-SHA256 `createBoundConfirmationCodec` on destructive `record_stock_movement` (>5 unit write-off) and `cancel_purchase_order` (with typed phrase check & non-elicitation token fallback), admin RBAC on `approve_purchase_order` & `list_security_audit_logs`, `sanitizeUntrustedText` on DB text, and `scripts/check-architecture.sh`.
5. **Testing, 25-Prompt Eval & Telemetry (`test/capstone.test.ts`, `evals/`):** Vitest Worker suite running inside `@cloudflare/vitest-plugin`, 25-prompt intent routing evals, and redacted JSON telemetry spans.
6. **Production Release Setup (`wrangler.jsonc`, `.github/workflows/ci.yml`, `RELEASE-CHECKLIST.md`):** Environment separation (`dev`, `staging`, `production`), CI gate (`typecheck`, `arch:check`, `test`, `eval:capstone`), and documented rollback via `wrangler versions list` + `wrangler rollback`.
7. **Commercial Brief & Acceptance (`CLIENT.md`):** Documented B2B pricing ($299/mo standard, $699/mo enterprise) and pilot warehouse feedback.

### Chosen Extra Capabilities (With Trade-Offs & Client Fallbacks)
1. **Resources & Prompts (`src/resources/inventory.ts`):** Exposes supplier directory (`stockroom-inv://suppliers`), catalog (`stockroom-inv://catalog`), and `weekly_stock_check` prompt. *Why needed:* Lets Claude attach stockroom context directly without extra tool calls. *Simpler rejected option:* Inline prose in instructions (bloats every turn). *Cost:* \$0. *Client fallback:* `list_suppliers` and `list_stock` plain tools serve ChatGPT.
2. **Search by Meaning (`pgvector` + Workers AI `bge-m3`):** Powers `search_supplier_terms` (cites `documentId:line` or abstains below `0.52`) and `find_inventory_items`. *Why needed:* Warehouse staff query MOQs, rush fees, and cold storage rules in plain English. *Simpler rejected option:* `ILIKE` keyword search (misses paraphrased terms). *Cost:* \$0 inside daily 10k-neuron Workers AI free tier, stored in existing Neon tables. *Client fallback:* Keyword SKU/name fallback built into `find_inventory_items`.
3. **Workers KV (`TENANT_SETTINGS`):** Caches supplier list (`org:<orgId>:suppliers:v1`, 120s TTL) to eliminate repeat Postgres round trips inside the reorder flow. *Cost:* \$0 (free KV quota).
4. **Skills over MCP (`src/skills/inventory-skills.ts`):** Exposes shared `weekly-reorder-review` plus per-company `company-playbook`. *Why needed:* Standardizes reorder review steps in Claude. *Cost:* \$0. *Client fallback:* `get_reorder_playbook` tool returns identical rules for ChatGPT.
5. **Durable Objects (`UserState`):** Persists multi-turn Purchase Order drafts (`add_to_po_draft`, `view_po_draft`, `submit_po_draft`) with 24h TTL alarm + exact 20 writes/min rate limit. *Cost:* \$0 on SQLite DO free tier (< \$5/mo scaled).
6. **Queues + Workflows (`STOCK_IMPORTS_QUEUE`, `StockValuationWorkflow`):** Handles physical cycle-count CSV batches reliably (`bulk_import_stock` + DLQ + mid-run D1 re-check) and month-end valuation reports (`start_valuation_report`, `get_valuation_status`). *Why needed:* Batch counts and multi-step valuations cannot stall synchronous `/mcp` requests. *Client fallback:* Polling tools `get_stock_import_status` and `get_valuation_status` work everywhere without MCP Tasks client support.

### Intentionally Left Out (1-Line Justification Each)
- **Enterprise SSO (`@better-auth/sso`):** Pilot warehouses use email/password OAuth; SAML/OIDC can be turned on per enterprise contract without changing inventory tables.
- **Dedicated Enterprise DB Provisioning:** Tenant router already routes `databaseBinding`, but pilot companies share forced-RLS Neon tables to stay at \$0 hosting cost.
- **Events Extension (`events/*`):** Warehouse managers pull live KPI dashboards and on-demand valuations directly rather than maintaining push-event client subscriptions across inconsistent client support.
- **Public Stripe Self-Serve & Consumer Listing:** B2B warehouse software is invoiced monthly/annually per company contract (`CLIENT.md`) instead of anonymous consumer checkout.

---

## 3. Setup & Demo Script

### Setup Summary
1. Applied `017_inventory_core.sql` to Neon Postgres (3NF tables + forced RLS across all 9 `Stockroom Inventory` tables).
2. Seeded pilot companies (`org_inv_alpha` Lahore Cold Logistics & `org_inv_beta` Karachi Pharmacy Supply) plus the active OAuth workspace (`company a's Company` — `6` active SKUs totaling `$2,094.50`, `3` suppliers, `3` POs), and embedded `supplier-terms.md` (`4` passages), `stock-audit-policy.md` (`3` passages), and SKU descriptions via Workers AI `@cf/baai/bge-m3`.
3. Deployed `learn-mcp-step-21` (`Version ID: 4cfc5c79-caee-4cda-acd0-cbf6869d407e`) to Cloudflare Workers with `AUTH_DB` (`learn-mcp-step-21-auth`), `TENANT_SETTINGS` KV, `USER_STATE` DO, `STOCK_IMPORTS_QUEUE` + DLQ, `VALUATION_WORKFLOW`, and Hyperdrive, and verified live across both Claude (`Otc-usman MCP`, `23` tools) and ChatGPT Plugins (`step-21`).

### 3-Minute Demo Script
1. **Executive Overview (0:00–0:45):** Ask for warehouse pulse -> intent routes to `get_inventory_dashboard` and renders `KPI Dashboard` widget.
2. **Low-Stock Reorder Flow (0:45–1:45):** Ask for low-stock SKUs (`Stock Table`), open the Reorder Form (`Reorder PO Form`), add to draft (`UserState` DO), submit a large PO (`pending_approval`), and approve as Admin in `Purchase Orders Card`.
3. **Safety & RAG Check (1:45–2:40):** Ask rush-fee policy (`search_supplier_terms` cites `supplier-terms.md:2`), ask off-topic payroll question (`abstained: true`), and attempt `-8` stock write-off to show HMAC confirmation phrase protection.
4. **Cross-Client Proof (2:40–3:00):** Show the same prompt flow rendering live in ChatGPT Plugins with zero client-specific branching.

---

## 4. Required Reading Note — [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/)

Instead of pitching "an MCP server with Neon Postgres," the commercial offer in `CLIENT.md` sells **predictable warehouse stock availability and automated reorder governance for small distributors at \$299/month per company**, delivering the concrete operational outcome of zero surprise stockouts and audited write-offs inside the client's existing AI chat workflow for under \$3/month in marginal infrastructure cost.

---

## 5. Screenshots & Recordings

- **Live Demo Video (<= 3 min):** _Pending recording link (`[Add YouTube / Loom demo link]`)_
- **10-Minute Project Defence Video:** _Pending recording link (`[Add 10-minute defence recording link]`)_
- **Screenshots Verified Across Both Clients (all 4 intent-driven MCP App screens rendered):**
  - `claude.png`: `get_inventory_dashboard` -> `Stockroom Inventory Overview` widget for `company a's Company` (`$2,094.50` inventory valuation, `6` active SKUs / `193` units on hand, `4` low-stock alerts, `2` open POs with `1` awaiting approval, Top Supplier `Alpine ThermoTech`, `0 line(s)` active DO draft).
  - `claude-stock-table.png`: `list_stock` -> `Warehouse Stock Levels` widget showing all `4` low-stock SKUs (`SKU-101 Insulated Gel Pack 500ml`, `SKU-102 EPS Cooler Box 24L`, `SKU-104 Tamper-Evident Pallet Seal`, `SKU-106 Thermal Foil Pallet Liner`) with `LOW STOCK` badges and `Draft Reorder` buttons.
  - `claude-reorder-form.png`: `open_reorder_form` -> `Create Purchase Order` widget preloaded with `3` suppliers (e.g. `Alpine ThermoTech (7d lead)`) and `6` SKUs (e.g. `SKU-106 — Thermal Foil Pallet Liner`), confirming Claude refused to fabricate nonexistent `SKU-ICE-200` / `PolarPack Cryo`.
  - `claude-connector.png`: `Otc-usman MCP` custom connector panel connected to `https://learn-mcp-step-21.otc-usman.workers.dev/mcp` (`23` tools across interactive, read-only, and write/delete categories).
  - `chatgpt.png`: `list_purchase_orders` (`Purchase Orders & Approvals` card showing `po_1001` `sent` + `Receive`, `po_1002` `$1,050.00` `pending_approval` + `Approve`, `po_1003` `received`) and `get_inventory_dashboard` (`Stockroom Inventory Overview` KPI card) rendered cleanly in ChatGPT Plugins.
  - `chatgpt-stock-table.png`: `list_stock` -> `Warehouse Stock Levels` widget in ChatGPT showing all `4` low-stock SKUs alongside a clean structured table.
  - `chatgpt-connector.png`: `step-21` ChatGPT Plugin settings connected as `companya@mail.com` to `https://learn-mcp-step-21.otc-usman.workers.dev/mcp`.

---

## 6. Reflection

- **What I built and learned:** Designed and shipped a greenfield multi-tenant **Stockroom Inventory** MCP App with 3NF Neon schema, forced RLS, Workers KV supplier caching, Durable Object PO drafts + rate limiting, Queue batch cycle counts, Cloudflare Workflow stock valuations, pgvector policy citations/abstention, 4 React widgets, HMAC destructive confirmations, 25-prompt eval coverage, and `@cloudflare/vitest-plugin` isolation tests.
- **What was hard and how I got past it:** Designing clean multi-client fallbacks (Resources/Skills/Tasks mapped cleanly to `list_suppliers`, `get_reorder_playbook`, `get_valuation_status`, and two-call `confirmationToken`) while enforcing strict 3NF and tenant-boundary static checks in CI without mixing any sales-domain legacy tables.
- **What I will learn next on my own:** Preparing for the PCDV-F / CCDV-F exam blueprint in Step 22 and running fault-injection drills directly on my own deployed Worker in Step 23.
