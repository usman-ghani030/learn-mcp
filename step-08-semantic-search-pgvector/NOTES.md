https://learn-mcp-step-08.otc-usman.workers.dev/mcp

# Step 08: Search by Meaning with pgvector — Answers That Cite or Abstain

- **Worker name:** `learn-mcp-step-08`
- **Hosted URL:** https://learn-mcp-step-08.otc-usman.workers.dev
- **Health endpoint:** https://learn-mcp-step-08.otc-usman.workers.dev/health
- **MCP endpoint:** https://learn-mcp-step-08.otc-usman.workers.dev/mcp
- **Auth DB (D1):** `learn-mcp-step-08-auth` (`1e9152b3-aa7e-40d3-aa1f-af7187e97665`)
- **KV Cache (`TENANT_SETTINGS`):** `0274ceefaad4438caeac0bfd72697eb1` (`learn-mcp-step-08-settings`)
- **Embeddings Model:** `@cf/baai/bge-m3` (1,024 dimensions) via Cloudflare Workers AI (`env.AI`), with deterministic test embedder (`EMBEDDING_MODE=test`) for CI

---

## 1. Retrieval Design, Citations, Threshold & Cost

- **Same Database & Forced RLS ([db/migrations/008_pgvector.sql](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-08-semantic-search-pgvector/db/migrations/008_pgvector.sql)):**
  - Stores `policy_documents`, `policy_passages (org_id, document_id, line, content, embedding vector(1024))`, and `products.description_embedding vector(1024)` + `search_tsv tsvector` inside Neon Postgres under the exact same composite `(org_id, ...)` keys, `FORCE ROW LEVEL SECURITY`, `mcp_connector` (`NOBYPASSRLS`), and `routeForTenant` transaction guard.
- **Same Model on Both Sides ([src/embeddings/embedder.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-08-semantic-search-pgvector/src/embeddings/embedder.ts)):**
  - Every stored passage and every incoming question must be embedded by `@cf/baai/bge-m3` (verified at `1,024` dimensions by `validateVector`), because cosine similarity compares direction in one shared latent space.
- **Citations & Abstention ([src/tools/search.ts](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-08-semantic-search-pgvector/src/tools/search.ts)):**
  - `search_sales_policy` returns top-3 passages with `documentId`, `line`, and cosine `similarity` (`1 - (embedding <=> $2)`).
  - **Chosen threshold:** **`0.55`** (`POLICY_SIMILARITY_THRESHOLD=0.55`). Below `0.55`, the tool returns zero passages and `abstained: true`, instructing the model to say plainly that company policies do not cover the question.
  - `find_products` searches `public.products` by semantic cosine distance plus exact SKU / `websearch_to_tsquery` keyword boost.
  - `add_policy_document` (admin-only) splits Markdown rules (`1..50`), validates `<= 20,000` chars, embeds via Workers AI, and replaces `(org_id, document_id)` in one transaction.
- **HNSW Indexes, `EXPLAIN` & Cost ([db/migrations/009_hnsw_index.sql](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-08-semantic-search-pgvector/db/migrations/009_hnsw_index.sql)):**
  - At `< 2,000` passages (`EXPLAIN ANALYZE SELECT ... ORDER BY embedding <=> $2 LIMIT 3`), Postgres chooses a fast sequential scan (~1–8 ms, exact 100% recall). The HNSW index (`idx_policy_passages_embedding_hnsw` with `vector_cosine_ops`) becomes valuable once tenants scale past thousands of passages per workspace.
  - **Storage & cost estimate per 1,000 passages:** Each `vector(1024)` uses `1024 * 4 = 4,096 bytes` (+ header/text ~5 KB/row -> **~5 MB** per 1,000 passages including HNSW overhead). Embedding 1,000 short passages (~30 tokens each = ~30k tokens) fits easily inside Workers AI's daily free Neurons allowance (~10,000 Neurons/day) or under ~$0.01 on paid Workers AI pricing.

---

## 2. Retrieval Evaluation & Client Verification

- `npm.cmd run eval:retrieval` evaluates 12 curated questions (5 answerable + 1 off-topic abstain per company profile: `standard` vs `enterprise`):
  - **Retrieval Eval ([eval-terminal.png](eval-terminal.png)):** `foundInTop3 = 10/10 (100%)`, `abstentions = 2/2 (100%)` @ threshold `0.55`.
- **Deployed endpoint:** `https://learn-mcp-step-08.otc-usman.workers.dev/mcp` (Workers AI `AI` + `HYPERDRIVE_SHARED` -> `neondb` + `HYPERDRIVE_ENTERPRISE` -> `stockroom_enterprise`, Vitest `3 passed (3)`).
- **Claude ([claude.png](claude.png), [claude-2.png](claude-2.png))**: Connected `Otc-usman MCP` exposing all 13 tools and answered *"What's our returns rule for opened items, and how many days do customers have for unopened returns?"* from `returns.md` citing line 1 (`30 days`) and line 2 (opened items non-returnable unless photographed within 48 hours).
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png))**: Connected `step-08` as `companyb@email.com` (`Enterprise` profile) and answered *"Can I give a 15% discount to a new customer?"* citing `policies/enterprise/discounts.md` Line 1 (`5%` max rep cap) and Line 2 (15% rebate requires Vice President sign-off).

<!-- Practice answers (fill before checking README answers):
Practice: 1 ?, 2 ?, ...
-->

---

## 3. Project Defence Video

- **Recording link:** `[add your up-to-5-minute unlisted YouTube / Loom / Drive link here before tagging step-08-done]`
  *(Cover: live Claude/ChatGPT demo, `search_sales_policy` + `forTenant` + RLS end-to-end, why `org_id` + forced RLS + `0.55` abstain keep tenants & grounding safe, and one change made.)*

---

## 4. Reflection

- **What I learned:** Keeping `vector(1024)` embeddings in Neon Postgres under `FORCE ROW LEVEL SECURITY` alongside strict citation formatting (`documentId` + `line`) and similarity abstention (`0.55`) guarantees each tenant receives only its own policy rules (`10%` standard vs. `5%` enterprise cap) without standing up a separate vector database.
- **What was hard and how I got past it:** Catching the `005_least_privilege_role.sql` `ALTER ROLE ... NOSUPERUSER` permission failure on Neon when migrating a second DB (`stockroom_enterprise`), aligning `HYPERDRIVE_SHARED`/`HYPERDRIVE_ENTERPRISE` bindings, and configuring Miniflare's local Hyperdrive defaults cleanly in `vitest.config.ts`.
- **What I will learn next on my own:** Interactive React MCP Apps UI widgets (`OrdersTable`, `SalesChart`, `OrderForm`) bundled cleanly as `ui://` resources with `@modelcontextprotocol/ext-apps` in Step 09.
