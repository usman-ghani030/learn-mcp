# Step 15 Notes — MCP Events (`learn-mcp-step-15`)

## Deployment & Endpoints

- **Worker URL:** `https://learn-mcp-step-15.otc-usman.workers.dev`
- **MCP Endpoint:** `https://learn-mcp-step-15.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-15.otc-usman.workers.dev/health` (`eventsExtension: true`, `eventsQueueBound: true`, `tasksExtension: true`, `workflowBound: true`)
- **OAuth Metadata:** `https://learn-mcp-step-15.otc-usman.workers.dev/.well-known/oauth-authorization-server`
- **D1 Auth DB:** `learn-mcp-step-15-auth`
- **Cloudflare Queues:** `learn-mcp-step-15-events` (DLQ: `learn-mcp-step-15-events-dlq`) + `learn-mcp-step-15-order-imports` (DLQ: `learn-mcp-step-15-order-imports-dlq`)
- **Cloudflare Workflow:** `generate-sales-report-step-15` (`GenerateSalesReportWorkflow`)

## Client Support Status (MCP Events `io.modelcontextprotocol/events`)

- **Claude (`claude.ai` / Claude Desktop):** Per the MCP Extensions client support matrix, native MCP Events support is not yet available in Claude. Clients use the `list_recent_events`, `subscribe_to_events`, `set_monthly_sales_threshold`, and `react_to_event` tools directly while the rest of the MCP server works identically.
- **ChatGPT (custom MCP server / Plugins):** Supports webhook delivery only for Events as of the current matrix; poll and push fall back cleanly through `list_recent_events` and `subscribe_to_events`.

## Architecture & State Trade-Off

- **Transactional Outbox (`db/migrations/014_events_outbox.sql`, `src/db/events.ts`, `src/tools/create-order.ts`):**
  - `create_order` writes `order.created` (small, actionable summary: `orderId`, `orderDate`, `customerName`, `totalUnits`, `totalCents`, `currency` — no PII) and, when cumulative monthly sales cross the company's `monthlyTargetCents`, `sales.threshold_reached` into `public.event_outbox` inside the **same Postgres transaction**. If order creation fails and rolls back, no outbox row is committed.
  - After Postgres commits, `publishOutboxEventsToQueue` sends each `TenantEnvelope<OutboxQueueMessage>` onto `EVENTS_QUEUE` (`learn-mcp-step-15-events`) so slow webhook endpoints never block `create_order`.
- **Where subscriptions and `lastThresholdSent` live (Design Trade-Off):**
  - **Chosen:** Per-user inside each user's `UserState` Durable Object (`org:<orgId>:user:<userId>`), paired with a company-scoped subscriber user-ID index (`events:subscribers:<orgId>` in KV) that the Queue consumer verifies against live D1 `member` records before fan-out.
  - **Trade-off:** Keeping subscriptions, seen-event deduplication (`MAX_SEEN_EVENT_IDS = 500`), poll inbox, and `lastThresholdSent` per month inside `UserState` keeps user-scoped state cleanly isolated from other members and extends Step 11's DO without introducing a second DO class. The trade-off is an index lookup + D1 membership check during company-wide fan-out for `sales.threshold_reached`, whereas a dedicated company-wide DO (`org:<orgId>`) would centralize fan-out in one object at the cost of mixing multiple users' webhooks into one storage boundary.
- **Webhook Security (`src/events/webhook.ts`):** Every webhook URL is validated explicitly (`https:` only, no credentials, blocking `localhost`, `.local`, `.internal`, and private/loopback/link-local IPv4/IPv6 ranges), and delivery uses `redirect: "manual"`, refusing `3xx` redirects.

## Verification

- Built widget bundles (`tsx widgets/build-widgets.ts`).
- Applied local and remote D1 auth migrations (`0001_better_auth.sql`, `0002_tenants.sql`) on `learn-mcp-step-15-auth`, and applied Neon migration `db/migrations/014_events_outbox.sql` on the `step-15` Neon branch (`org_4d9450373e27` seeded with 12 orders, 8 active products, and 14 policy passages).
- Ran `wrangler types` and `tsc --noEmit` — zero TypeScript errors.
- Ran `vitest run` (`test/events.test.ts` and `test/tasks.test.ts`) in Cloudflare Workers runtime via `@cloudflare/vitest-plugin` (11/11 tests passed) — covering SQL `org_id` audit, `capabilities.events`, webhook SSRF + redirect blocking, atomic outbox + rollback, duplicate Queue message deduplication, monthly `lastThresholdSent` guard, cross-company isolation, and `react_to_event` -> Workflow Task launch.
- Verified live `GET /health` (`eventsExtension: true`, `eventsQueueBound: true`, `hyperdriveSharedBound: true`, `hyperdriveEnterpriseBound: true`), `GET /.well-known/oauth-authorization-server`, and `POST /mcp` (`401`).
- Verified live end-to-end in **ChatGPT** (`companya@email.com`) and **Claude** (`Sonnet 5.5`):
  - `open_order_form` + `create_order` created `ord_bcab2ea6` (`$96.00` in ChatGPT) and `ord_ce519fce` (`$185.00` in Claude), atomically writing `order.created` (`evt_c2aad0d0177146`, `evt_71f5a374e1994e`) to the outbox and transitioning through `EVENTS_QUEUE` (`queued` -> `delivered`).
  - `list_recent_events` returned both delivered `order.created` events across both clients (note: `sales.threshold_reached` did not fire in those runs because the company's `monthlyTargetCents` remained at the default `$15,000.00` threshold rather than being lowered via `set_monthly_sales_threshold`).

## Screenshots

- Claude:
  - `claude.png`: `open_order_form` catalog + `create_order` confirmation (`ord_ce519fce`, `$185.00`).
  - `claude-2.png`: `list_recent_events` showing `evt_71f5a374e1994e` (`order.created`, `delivered`) and `evt_c2aad0d0177146`.
  - `claude-3.png`: Claude custom connector overview (`https://learn-mcp-step-15.otc-usman.workers.dev/mcp`, 32 tools connected).
- ChatGPT:
  - `chatgpt.png`: `open_order_form` + `create_order` receipt (`ord_bcab2ea6`, `$96.00`).
  - `chatgpt-2.png`: Emitted `order.created` event ID (`evt_c2aad0d0177146`) and `list_recent_events` verification (`queued`, 2 poll subscriptions).
  - `chatgpt-3.png`: `list_recent_events` showing both `evt_71f5a374e1994e` and `evt_c2aad0d0177146` with `Delivered` status.
  - `chatgpt-4.png` / `chatgpt-5.png`: Threshold status check before `set_monthly_sales_threshold`.
  - `chatgpt-6.png`: ChatGPT plugin details (`step-15`, `companya@email.com`, `https://learn-mcp-step-15.otc-usman.workers.dev/mcp`).

## Reflection

- **What I learned:** Combining a Postgres transactional outbox with a Cloudflare Queue and per-user Durable Object guarantees that rolled-back orders never emit events, slow webhooks never block tool responses, and duplicate queue deliveries are safely ignored via `eventId`.
- **What was hard and how I got past it:** Avoiding repeated `sales.threshold_reached` spam once a month crosses target without trusting mutable caches required enforcing deduplication at both layers — checking existing monthly outbox threshold entries in Postgres and tracking `lastThresholdSent[month]` inside `UserState`.
- **What I will learn next on my own:** Hardening tokens, least-privilege controls, elicitation confirmations, prompt injection defenses, and security auditing across the entire server in Step 16.
