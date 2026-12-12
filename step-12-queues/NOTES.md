# Step 12: Background Work with Queues — Verification & Design Notes

## 1. Deployed Server & Endpoints
- **Worker Name:** `learn-mcp-step-12`
- **Production Endpoint:** `https://learn-mcp-step-12.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-12.otc-usman.workers.dev/health`
- **Cloudflare Bindings:**
  - Queues Producer: `ORDER_IMPORTS_QUEUE` -> `learn-mcp-step-12-order-imports`
  - Queues Consumers: `learn-mcp-step-12-order-imports` (`max_batch_size: 10`, `max_batch_timeout: 5`, `max_retries: 3`, `retry_delay: 10`, `dead_letter_queue: "learn-mcp-step-12-order-imports-dlq"`) + consumer for `learn-mcp-step-12-order-imports-dlq`
  - Durable Object: `USER_STATE` (`UserState`)
  - Auth DB: D1 `learn-mcp-step-12-auth` · KV: `learn-mcp-step-12-settings` · Business DB: Neon `step-12` branch (`011_imports.sql`)

## 2. Producer, Consumer, Idempotency & Authority Checks
- **`bulk_import_orders` (`src/tools/imports.ts`):** Validates CSV size (`100,000` chars / `500` rows max) and header (`customer_id,product_id,quantity[,order_date]`), creates an `imports` row in Neon (`queued`), enqueues batches of `50` rows wrapped in `createTenantEnvelope(caller, ...)` onto `learn-mcp-step-12-order-imports`, and returns `importId` immediately. Enforces `enforceWriteRateLimit` before queuing.
- **Looking ahead (File Uploads extension):** Inline CSV arguments consume model context, so the 100 KB / 500 row cap returns a clear limit message. Once clients support the experimental MCP File Uploads extension, `bulk_import_orders` will return a short-lived pre-signed R2 upload URL keyed under `org:<orgId>:imports/<importId>.csv` and read the object out-of-band in the queue consumer.
- **Idempotent Queue Consumer (`src/queues/order-import-consumer.ts` + `src/db/imports.ts`):**
  - Re-checks `env.AUTH_DB` live D1 membership (`member` + `organization` + `tenants`) on every batch; if the initiating user was removed or lost import permission mid-import, the import is marked `refused` with a clear `refusal_reason` and remaining batches `ack` cleanly without writing orders.
  - Keys every row cleanly by `(org_id, import_id, row_number)` in `public.import_rows` (`PRIMARY KEY (org_id, import_id, row_number)`, `ON CONFLICT DO NOTHING`) and recomputes `rows_done` / `rows_failed` directly from `COUNT(*)` so duplicate/at-least-once deliveries never create duplicate orders or skew counters.
  - **Retry vs Ack:** Permanent CSV/domain validation failures (`missing customer`, `inactive product`, invalid `quantity`/`order_date`) record `'failed'` with the row reason and `ack`; transient connection/timeout errors trigger `message.retry({ delaySeconds: 10 })`; messages exhausting 3 retries route to `learn-mcp-step-12-order-imports-dlq`, whose consumer marks unresolved rows `'failed'` so imports always finish.
- **`get_import_status`:** Read-only lookup scoped to `org_id = $1 AND created_by_user_id = $3`, returning `status`, `finished`, counts, and up to 20 per-row failure reasons cleanly.

## 3. Automated Tests (`test/queues.test.ts`)
- Verifies all SQL statements in `AUDITABLE_BUSINESS_QUERIES` (including `imports` and `import_rows`) include `org_id`.
- Verifies `/health` reports `queueBound: true` and unauthenticated `/mcp` returns `401`.
- Batches `55` CSV rows into `50 + 5` queue envelopes, tests duplicate message delivery (`53` orders, zero duplicates, `2` per-row failures), and rejects cross-company `get_import_status`.
- Removes a user from D1 mid-import after batch 1 and proves batch 2 stops cleanly (`status = 'refused'`).
- Proves transient failures trigger `retry()` and DLQ messages finalize `rowsFailed` instead of leaving imports stuck.

## 4. Live Client Verification
- **Claude (`claude.png`, `claude-2.png`):**
  - Connected `https://learn-mcp-step-12.otc-usman.workers.dev/mcp` as **Otc-usman MCP** (21 tools listed including `bulk_import_orders` and `get_import_status`).
  - Signed into `company a's Company`, rendered `open_order_form` (`Basmati Rice 25kg (SKU-PROD_01) — $48.00`) and `list_orders` (`12` seeded orders, `$6,319.00`), resolving the live IDs for queue-backed CSV import tests.
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`):**
  - Connected **step-12** plugin as `companya@email.com` (`https://learn-mcp-step-12.otc-usman.workers.dev/mcp`).
  - Signed into `company a's Company`, rendered `open_order_form`, and extracted all 6 live customer IDs (`cust_04`, `cust_03`, `cust_01`, `cust_02`, etc.) ready for background CSV import & status checks.

## 5. Reflection (Step 12)
- **What I built and learned:** I added `bulk_import_orders` and `get_import_status` backed by Cloudflare Queues (`learn-mcp-step-12-order-imports` and its dead-letter queue `learn-mcp-step-12-order-imports-dlq`) and `public.imports` / `public.import_rows` in Neon, keying each row on `(org_id, import_id, row_number)` so duplicate deliveries stay idempotent and re-checking live D1 membership mid-import.
- **What was hard and how I got past it:** When two Hyperdrive configs were created with Wrangler's default binding name, `HYPERDRIVE` pointed only to the enterprise database (`stockroom_enterprise`), hiding `company a's Company` rows in `neondb`; explicitly declaring `HYPERDRIVE_SHARED` and `HYPERDRIVE_ENTERPRISE` in `wrangler.jsonc` routed the connector to the right seeded database immediately.
- **What I will learn next on my own:** How to orchestrate multi-stage durable jobs that survive crashes and pause for human approval via `step.waitForEvent` using Cloudflare Workflows in Step 13.
