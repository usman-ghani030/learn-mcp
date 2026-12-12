# Step 13: Durable Jobs with Cloudflare Workflows — Verification & Design Notes

## 1. Deployed Server & Endpoints
- **Worker Name:** `learn-mcp-step-13`
- **Production Endpoint:** `https://learn-mcp-step-13.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-13.otc-usman.workers.dev/health`
- **Cloudflare Bindings:**
  - Workflow: `SALES_REPORT_WORKFLOW` -> `GenerateSalesReportWorkflow` (`generate-sales-report-step-13`)
  - Queues: `ORDER_IMPORTS_QUEUE` -> `learn-mcp-step-13-order-imports` (+ DLQ `learn-mcp-step-13-order-imports-dlq`)
  - Durable Object: `USER_STATE` (`UserState`)
  - Auth DB: D1 `learn-mcp-step-13-auth` · KV: `learn-mcp-step-13-settings` · Business DB: Neon `step-13` branch (`012_reports.sql`)

## 2. Durable Workflow Architecture & Idempotency
- **`GenerateSalesReportWorkflow` (`src/workflows/sales-report.ts`):**
  1. `init-report`: records `public.reports` (`PRIMARY KEY (org_id, run_id)`) idempotently via `ON CONFLICT (org_id, run_id) DO UPDATE`.
  2. `read-sales-page-N`: reads non-cancelled orders in deterministic `ORDER BY order_date, order_id, line_number` pages (`50` lines/step) through `routeForTenant`. Each page step saves its result so a crash or Worker redeploy resumes cleanly without repeating finished pages.
  3. `compute-summary`: deterministic `aggregateSalesReport` totals by month, product, and customer.
  4. `save-report-draft`: idempotent JSONB upsert setting status `waiting_approval`.
  5. `wait-for-manager-approval`: pauses with **`step.waitForEvent("manager-approval", { timeout: "7 days" })`**, consuming **zero CPU** while waiting.
  6. `verify-authority-and-publish`: re-queries `env.AUTH_DB` right before publishing to verify the approver is still `admin`/`owner` and the run's starter is still an active member of `orgId`; otherwise marks `status = 'refused'` with a clear reason without publishing.
- **MCP Tools (`src/tools/reports.ts`):**
  - `start_sales_report` (`readOnlyHint: false`, rate-limited): creates the `public.reports` row + starts `SALES_REPORT_WORKFLOW` wrapped in `createTenantEnvelope` and returns `runId` right away.
  - `get_report_status` (`readOnlyHint: true`): scopes lookup to `caller.orgId`, returning `status`, `currentStep`, live `workflowEngineStatus`, and concise summary metrics without raw rows.
  - `approve_report` (`readOnlyHint: false`, `requireAdminRole`, rate-limited): verifies `runId` belongs to `caller.orgId` and sends `manager-approval` event to resume the Workflow.

## 3. Automated Tests (`test/workflows.test.ts`)
- Verifies all SQL queries across business, import, and report tables enforce `org_id`.
- Verifies `/health` reports `workflowBound: true`, `queueBound: true`, `durableObjectBound: true`, and unauthenticated `/mcp` returns `401`.
- Proves cross-company isolation for `get_report_status` and `approve_report` + `403` block for `member` callers.
- Demotes the approving admin to `member` in D1 between `approve_report` and publish and proves `authorizeAndPublishReport` refuses publication (`status: "refused"`, `publishedAt: null`), then publishes cleanly once authority is restored.

## 4. Live Client Verification
- **Claude (`claude.png`, `claude-2.png`):**
  - Connected `https://learn-mcp-step-13.otc-usman.workers.dev/mcp` as **Otc-usman MCP** (`24` tools registered including `start_sales_report`, `get_report_status`, and `approve_report`).
  - Started `2026` year-end sales report run `rpt_a96060624608`, then polled `get_report_status` and observed the live Cloudflare Workflow advance cleanly to `current_step: wait-for-approval` (`status: waiting_approval`, `workflowEngineStatus: running`) with persisted summary totals (`0` orders prior to seeding/matching).
- **ChatGPT (`chatgpt.png`, `chatgpt-2.png`, `chatgpt-3.png`):**
  - Connected **step-13** plugin as `companya@email.com` (`https://learn-mcp-step-13.otc-usman.workers.dev/mcp`).
  - Started `2026` year-end sales report run `rpt_7acc8e226978` (`company a's Company`, status `Running`, step `Queued`), then polled `get_report_status` to confirm transition to `current_step: wait-for-approval` (`status: waiting_approval`, `workflowEngine: running`, `Errors: None`).

## 5. Reflection (Step 13)
- **What I built and learned:** I added `GenerateSalesReportWorkflow` (`generate-sales-report-step-13`) plus `start_sales_report`, `get_report_status`, and `approve_report`, persisting intermediate state in Neon (`public.reports`) across `step.do` calls, pausing at zero CPU in `step.waitForEvent("manager-approval")`, and re-checking live D1 admin/member authority right before publishing.
- **What was hard and how I got past it:** Keeping durable steps idempotent under retries and enforcing permission changes that happen while a Workflow pauses took careful ordering (`ON CONFLICT (org_id, run_id)` upserts + deterministic `ORDER BY` paging + live D1 re-check in `authorizeAndPublishReport`); testing the demoted-approver path in `test/workflows.test.ts` verified that stale approvals are refused cleanly.
- **What I will learn next on my own:** How Step 14 exposes this same Cloudflare Workflow as a standard MCP Task (`io.modelcontextprotocol/tasks`) with progress reporting, `input_required` elicitation, cancellation, and a `TaskStatus` widget while keeping Step 13 tools as fallbacks.
