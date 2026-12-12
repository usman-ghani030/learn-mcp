https://learn-mcp-step-05.otc-usman.workers.dev/mcp

# Step 05: Designing Relational Databases (Neon Postgres)

- **Worker name:** `learn-mcp-step-05`
- **Hosted URL:** https://learn-mcp-step-05.otc-usman.workers.dev
- **Health endpoint:** https://learn-mcp-step-05.otc-usman.workers.dev/health
- **MCP endpoint:** https://learn-mcp-step-05.otc-usman.workers.dev/mcp
- **Auth DB (D1):** `learn-mcp-step-05-auth` (`d44d5b84-eae4-4bb6-bab7-6b1b446e1537`)
- **Business DB:** Neon serverless Postgres via `pg` (`node-postgres`) using `DATABASE_URL` secret (Auth remains strictly in D1; KV `NOTES` removed)

---

## 1. Normalization Walkthrough: Flat Spreadsheet -> 1NF -> 2NF -> 3NF

Starting from Stockroom's legacy spreadsheet dump (`staging.flat_sales` in [001_staging_flat_sales.sql](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-05-relational-databases/db/migrations/001_staging_flat_sales.sql)):

### Unnormalized (`staging.flat_sales`) & Its Three Anomalies
- **1NF Violation (`products_raw`):** Orders like `ord_1004` and `ord_1009` pack multiple products into one delimited text cell (`"prod_02:Cooking Oil 5L:...;prod_04:Red Lentils 10kg:..."`), so SQL cannot sum or join individual products reliably.
- **Update Anomaly:** `Karachi Foods` (`cust_01`) appears across multiple rows (`ord_1001`, `ord_1005`, `ord_1007`, `ord_1011`). Older rows store `customer_city = 'Karachi'` while newer rows store `'Lahore'`. Updating a customer's city requires updating every historical row or leaving contradictory cities behind.
- **Insert Anomaly:** You cannot record a brand-new customer or a brand-new product unless you invent a dummy `order_id` with fabricated or `NULL` order fields.
- **Delete Anomaly:** Deleting `ord_1010` removes the sole record of customer `cust_06` (`Multan Cash & Carry`) and product `prod_06` (`Green Tea 500g`).

### First Normal Form (1NF) — [002_1nf.sql](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-05-relational-databases/db/migrations/002_1nf.sql)
- **Rule:** Every column must be atomic (single value per cell), with no repeating groups and a unique primary key.
- **Change:** `staging.sales_1nf` gives every order item its own row keyed by `(org_id, order_id, line_number)` and removes the comma-separated `products_raw` column.

### Second Normal Form (2NF) — [003_2nf.sql](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-05-relational-databases/db/migrations/003_2nf.sql)
- **Rule:** In a table with a composite primary key `(org_id, order_id, line_number)`, no non-key column may depend on only *part* of the key.
- **Violating columns in `staging.sales_1nf`:** `order_date`, `status`, `customer_id`, `customer_name`, `customer_email`, and `customer_city` depend only on `(org_id, order_id)`, not `line_number`.
- **Change:** Split into `staging.orders_2nf (org_id, order_id, ...)` and `staging.order_lines_2nf (org_id, order_id, line_number, product_id, product_name, ...)`.

### Third Normal Form (3NF) — [004_3nf.sql](file:///c:/Users/HP/Desktop/fde-mcp/learn-mcp/step-05-relational-databases/db/migrations/004_3nf.sql)
- **Rule:** No non-key column may depend transitively on another non-key column; each fact lives once in the table it describes.
- **Violating columns in 2NF:**
  - `customer_name`, `customer_email`, `customer_city` depended transitively on `customer_id` inside `orders_2nf`.
  - `product_name`, `category_name`, `catalog_price_cents` depended transitively on `product_id` inside `order_lines_2nf`.
  - `category_name` describes a category rather than an individual product.
- **Normalized tables (`public.*`):** `categories`, `customers`, `products`, `orders`, and `order_items`.
- **Tenant-scoped keys:** Every table owns `org_id TEXT NOT NULL`, uses composite primary keys `(org_id, <entity_id>)`, and declares composite foreign keys (`FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)`), so a row in one company can never point to another company's row.
- **Intentional copy on purpose (`order_items.unit_price_cents`):** Kept on each line item so raising `products.catalog_price_cents` never rewrites historical invoice revenue.

---

## 2. Entity-Relationship Diagram

```mermaid
erDiagram
    CATEGORIES {
        text org_id PK
        text category_id PK
        text name
    }
    CUSTOMERS {
        text org_id PK
        text customer_id PK
        text name
        text email
        text city
        timestamptz created_at
    }
    PRODUCTS {
        text org_id PK
        text product_id PK
        text category_id FK
        text sku
        text name
        integer catalog_price_cents
        boolean active
    }
    ORDERS {
        text org_id PK
        text order_id PK
        text customer_id FK
        date order_date
        text status
    }
    ORDER_ITEMS {
        text org_id PK
        text order_id PK,FK
        integer line_number PK
        text product_id FK
        integer quantity
        integer unit_price_cents
    }

    CATEGORIES ||--o{ PRODUCTS : "has"
    CUSTOMERS ||--o{ ORDERS : "places"
    ORDERS ||--|{ ORDER_ITEMS : "contains"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold_on"
```

---

## 3. Read-Only MCP Tools

All three tools are marked `readOnlyHint: true` and scope every row query to `caller.orgId` resolved from the Better Auth JWT + live D1 `member` check (`never` from model arguments). Raw SQL from the model is rejected by schema.

1. `describe_schema` — inspects live `information_schema.columns` and `pg_constraint` (PK, FK, UNIQUE, CHECK) for `public` (and optionally `staging`).
2. `answer_business_question` — executes one of 10 named, parameterized queries (`revenue_by_customer`, `revenue_by_category`, `top_products`, `monthly_revenue`, `order_details`, `orders_by_status`, `customers_without_orders`, `products_never_ordered`, `price_drift_orders`, `city_sales_breakdown`).
3. `compare_designs` — compares `staging.flat_sales` against `public.*` row counts, `products_raw` 1NF multi-value cells, conflicting city update anomalies, and insert/delete anomaly protections.

---

## 4. Database Setup & Verification Commands

```powershell
# 1. Run Postgres migrations on your Neon branch (set DATABASE_URL in .dev.vars first)
npm.cmd run db:migrate

# 2. Seed your signed-in D1 company org_id from org_demo
npm.cmd run db:seed -- --org-id <YOUR_ORG_ID>

# 3. Upload Neon connection string to Cloudflare Worker secrets
npx.cmd wrangler secret put DATABASE_URL

# 4. Run typecheck + Vitest tests (add real DATABASE_URL to run live Postgres suite too)
npm.cmd run typecheck
npm.cmd test
```

---

## 5. Practice & Verification Status

### Practice Answers (Step 05 Questions 1–10)
1. **C** · 2. **A** · 3. **D** · 4. **B** · 5. **A** · 6. **C** · 7. **B** · 8. **D** · 9. **A** · 10. **C**

### Automated Test & Deployment Check
- `npm.cmd run typecheck` and Vitest (`workerd`, 6 passed | 1 skipped offline before Neon URL) passed before deploying `https://learn-mcp-step-05.otc-usman.workers.dev/mcp`.
- **Claude ([claude.png](claude.png), [claude-2.png](claude-2.png))**: Connected `Otc-usman MCP` to `https://learn-mcp-step-05.otc-usman.workers.dev/mcp` (`Sign-in required`) with read-only tools `describe_schema`, `answer_business_question`, and `compare_designs`, signed in as company `org_241d6414667e`, and inspected the live 5-table `public` schema (`categories`, `customers`, `products`, `orders`, `order_items`) and composite primary/foreign keys.
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png))**: Connected `step-05` at `https://learn-mcp-step-05.otc-usman.workers.dev/mcp` via OAuth (`stockroom@mail.com`), and inspected all 9 tables across the 5 `public` production tables and 4 `staging` normalization tables.

---

## 6. Reflection

- **What I learned:** Separating D1 authentication (`learn-mcp-step-05-auth`) from Neon Postgres business data (`public.*`) and normalizing from flat spreadsheets through 1NF and 2NF to 3NF with composite `(org_id, ...)` primary and foreign keys prevents cross-tenant references and update anomalies while keeping historical `unit_price_cents` accurate.
- **What was hard and how I got past it:** Ensuring each signed-in D1 company (`org_241d6414667e`) had its own seeded rows in Neon alongside `org_demo`, and surfacing clear schema/anomaly answers safely without ever accepting raw SQL from the model; resolved with a tracked SQL migration runner, `db:seed -- --org-id`, and fixed parameterized queries.
- **What I will learn next on my own:** Connection pooling via Cloudflare Hyperdrive, least-privilege `NOBYPASSRLS` Postgres roles, cursor pagination, transactional writes, and forced Row-Level Security in Step 06.
