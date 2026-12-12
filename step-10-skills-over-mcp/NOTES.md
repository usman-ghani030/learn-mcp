# Step 10: Skills over MCP — Verification & Design Notes

## 1. Deployed Server & Endpoints
- **Worker Name:** `learn-mcp-step-10`
- **Production Endpoint:** `https://learn-mcp-step-10.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-10.otc-usman.workers.dev/health`
- **Auth & Consent:** Better Auth OAuth 2.1 with PKCE, D1 database `learn-mcp-step-10-auth`, KV cache `learn-mcp-step-10-settings`, and neon-backed RLS business database (`step-10` branch + Hyperdrive).

## 2. Skills Served (`@modelcontextprotocol/server/ext/skills`)
Attached `SkillsExtension` (`io.modelcontextprotocol/skills`, SEP-2640) inside `src/server.ts` before transport connection, using a custom request-scoped `SkillSource` (`src/skills/source.ts`) with `cacheHint: { ttlMs: 0, cacheScope: "private" }` and SHA-256 digests generated via `skillEntry(...)`:

1. **`monthly-sales-review` (shared Stockroom skill):**
   - `skill://stockroom/monthly-sales-review/SKILL.md`
   - `skill://stockroom/monthly-sales-review/references/CHECKLIST.md`
   - Bundled cleanly at build time from `skills/monthly-sales-review/` into `src/skills/shared-assets.ts` via `npm run build:widgets`.
   - Guides the multi-step monthly sales review workflow across `company-playbook`, `get_sales_summary` (Sales Chart widget), `list_orders` (Orders Table widget), and `search_sales_policy` (cited line numbers).

2. **`company-playbook` (per-company dynamic skill):**
   - `skill://stockroom/company-playbook/SKILL.md`
   - `skill://stockroom/company-playbook/PLAYBOOK_DATA.json`
   - Built per request from the verified OAuth token's `orgId` (`tenant_settings` + `company_playbook` table in Postgres with forced RLS).
   - Free-text admin notes (`salesTargetsNote`, `productTermsNote`, `signOffStepsNote`, max 500 chars each) are sanitized (`sanitizePlaybookField`) and placed inside an explicit JSON untrusted-data block + `PLAYBOOK_DATA.json`, keeping operational procedure instructions fixed and immutable.
   - Admin mutations via `update_company_playbook` (or `update_company_settings`) immediately produce a new `SKILL.md` / JSON SHA-256 `digest` and trigger `mcpHandler.notify.resourcesChanged()`.
   - Canonical URIs omit tenant identifiers and `get`/`read` check an exact allowlist map for the active tenant, so cross-company or arbitrary `skill://` paths return `undefined`.

## 3. Client Support Status (MCP Skills Extension)
- **Protocol & SDK:** `io.modelcontextprotocol/skills` (SEP-2640) implemented directly with `@modelcontextprotocol/server/ext/skills`.
- **Claude & ChatGPT:** Client support for MCP Skills over remote connectors is rolling out as a beta capability. Where a client does not yet list MCP Skills natively, inspect `skills/list`, `skills/get`, and `resources/read` directly via the MCP Inspector (`npx @modelcontextprotocol/inspector`) or run the same flow through the existing `sales-review-brief` MCP prompt and single-company tools.

## 4. Tool Descriptions vs Skill Boundaries
- **`list_orders`, `get_sales_summary`, `search_sales_policy`:** Focused strictly on single-tool parameters, return units, widget links, limits, and abstention/citation rules.
- **Multi-step workflows:** Cross-tool executive review sequences ("first check targets, then chart monthly revenue, then review pending orders, then check policy lines") live in `monthly-sales-review` + `references/CHECKLIST.md`, avoiding bloated per-tool system instructions.

## 5. Automated Checks & Security Tests
- `test/skills.test.ts` (Workers runtime via `@cloudflare/vitest-plugin`):
  - SQL tenant audit across all `AUDITABLE_BUSINESS_QUERIES` including `company_playbook:get` and `company_playbook:upsert`.
  - `/health` metadata check and unauthenticated `POST /mcp` -> `401` challenge check.
  - `skills/list`, `skills/get`, `resources/read` isolation between two companies (`org_alpha` PKR vs `org_beta` USD), verifying shared skill digest identity, distinct per-company digests, `cacheScope: "private"`, and rejection of forged cross-tenant `skill://` URIs.
  - Admin vs member RBAC test: `member` calling `update_company_playbook` fails with `403`, while `admin` succeeds, notifies `resourcesChanged`, and updates the skill's SHA-256 `digest`.
  - Prompt-injection sanitization test for triple backticks and YAML frontmatter delimiters inside admin notes.

## 6. Live Client & Inspector Verification
- **Claude (`claude.png`, `claude-2.png`):**
  - Connected `https://learn-mcp-step-10.otc-usman.workers.dev/mcp` as **Otc-usman MCP** (`update_company_playbook` listed under Write/delete tools alongside interactive widgets and read-only tools).
  - Signed into `company a's Company` (`org_d8ee9c9722f7`, `admin`, `shared` tier). Claude identified the server-advertised `monthly-sales-review` and `company-playbook` skills from server instructions plus workspace defaults (`USD`, fiscal year month `1`, high-value threshold `50,000` cents / `$500.00`), and noted that the hosted client does not yet expose `skills/list` / `skill://` resources directly.
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):**
  - Connected as `companyb@email.com` (`company b's Company`, `Admin`, `USD`).
  - Running the monthly sales review invoked `list_orders` (Orders Table widget) and `get_sales_summary` (Sales Chart widget), showed `USD` settings (`$500` threshold, January start), and explicitly abstained from inventing a monthly revenue target when the client could not yet fetch the `company-playbook` skill text over the connector.
- **MCP Inspector (`npx @modelcontextprotocol/inspector`):**
  - Local `test/skills.test.ts` verified full protocol payloads (`skills/list`, `skills/get`, `resources/read`, cross-company URI rejection, `403` member block, and SHA-256 digest rotation on update).
- **2-minute Defence Video:**
  - *Record & link if submitting video separately.*

## 7. Reflection (Step 10)
- **What I built and learned:** I added the `@modelcontextprotocol/server/ext/skills` extension (`SkillsExtension` + `skillEntry`) to expose a versioned shared skill (`monthly-sales-review`) and a dynamic, tenant-scoped `company-playbook` backed by RLS-enforced Postgres (`public.company_playbook`), with `cacheScope: "private"` and SHA-256 digest rotation when admins update settings or playbooks.
- **What was hard and how I got past it:** Hosted clients (Claude and ChatGPT) are still rolling out native MCP Skills support, so `skills/list` and `skill://` resources aren't retrieved directly in every client UI yet; I verified the protocol end-to-end with `WebStandardStreamableHTTPServerTransport` tests (`5/5` passing) and confirmed honest abstention behavior when clients run the monthly sales review workflow without playbook text.
- **What I will learn next on my own:** How to use Cloudflare Durable Objects in Step 11 for strongly consistent per-user draft orders, per-minute rate limits, and cleanup alarms while keeping `/mcp` stateless.
