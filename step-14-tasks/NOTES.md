# Step 14 Notes — Long-running work with MCP Tasks (`learn-mcp-step-14`)

## Deployment & Endpoints

- **Worker URL:** `https://learn-mcp-step-14.otc-usman.workers.dev`
- **MCP Endpoint:** `https://learn-mcp-step-14.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-14.otc-usman.workers.dev/health` (`tasksExtension: true`, `workflowBound: true`, includes `ui://stockroom/task-status.html`)
- **OAuth Metadata:** `https://learn-mcp-step-14.otc-usman.workers.dev/.well-known/oauth-authorization-server`
- **D1 Auth DB:** `learn-mcp-step-14-auth`
- **Cloudflare Workflow:** `generate-sales-report-step-14` (`GenerateSalesReportWorkflow`, binding `SALES_REPORT_WORKFLOW`)
- **Cloudflare Queues:** `learn-mcp-step-14-order-imports` (DLQ: `learn-mcp-step-14-order-imports-dlq`)

## Architecture & What I Built

1. **MCP Tasks protocol (`src/tasks/tasks-handlers.ts`):**
   - Advertises `capabilities.tasks` (`list`, `cancel`, `requests.tools.call`) and registers `tasks/get`, `tasks/list`, `tasks/result`, `tasks/cancel`, and `tasks/update` on the stateless `McpServer`.
   - Every task ID is resolved strictly via `org_id = $1 AND run_id = $2`; foreign companies receive the exact same `"Task '<id>' not found."` error as missing IDs so existence is never leaked.
2. **Task-backed report tool + `TaskStatus` widget (`src/tools/reports.ts`, `widgets/src/TaskStatus.tsx`):**
   - Added `generate_sales_report` (`execution: { taskSupport: "optional" }`) bound to `ui://stockroom/task-status.html`, supporting `months` (`1` to `60`, default `12`).
   - Built the `TaskStatus` React widget displaying task progress percentage, active Workflow stage, `months > 12` confirmation controls, cancel button, and live polling (`get_report_status` fallback for hosts without native `tasks/*` UI).
3. **Human-in-the-loop `input_required` & cancellation (`src/workflows/sales-report.ts`, `db/migrations/013_report_tasks.sql`):**
   - Reports spanning more than 12 months (`months > 12`) pause at `input_required` (`step.waitForEvent("wait-for-large-report-confirm")`) until confirmed via `tasks/update` or `confirm_report_task`.
   - Before resuming from `input_required`, `authorizeTaskInputResponse` verifies exact owner identity (`orgId` + `userId`) and re-checks live D1 `member` status — cancelling and terminating the Workflow if membership was revoked while waiting.
   - `tasks/cancel` (and `cancel_report_task`) terminates the running Workflow instance and marks the Neon `public.reports` row as `cancelled`.
4. **Client support & Step 13 fallback tools:**
   - Because client UI support for MCP Tasks (specification `2025-11-25`) is still rolling out across Claude and ChatGPT, the server keeps all three Step 13 fallback tools (`start_sales_report`, `get_report_status`, `approve_report`) plus `confirm_report_task` and `cancel_report_task` active alongside `generate_sales_report`.

## Verification

- Built widget bundles (`tsx widgets/build-widgets.ts`), including `TASK_STATUS_HTML` (`ui://stockroom/task-status.html`).
- Applied local and remote D1 auth migrations (`0001_better_auth.sql`, `0002_tenants.sql`) on `learn-mcp-step-14-auth`, and applied Neon migration `db/migrations/013_report_tasks.sql` on the `step-14` Neon branch.
- Ran `wrangler types` and `tsc --noEmit` — zero TypeScript errors.
- Ran `vitest run test/tasks.test.ts` in Cloudflare Workers runtime via `@cloudflare/vitest-plugin` (7/7 tests passed) — covering SQL `org_id` audit, `capabilities.tasks` + `TaskStatus` UI metadata, 12-month task progress & `tasks/result`, `>12`-month `input_required` confirmation & mid-wait D1 membership revocation cancellation, `tasks/cancel`, cross-company `"Task '<id>' not found."` isolation, and Step 13 fallback tools.
- Verified live `POST /mcp` (`401`), `GET /health` (`tasksExtension: true`, `workflowBound: true`), and `GET /.well-known/oauth-authorization-server`.
- Verified live end-to-end in **Claude** (`Sonnet 5.5`) and **ChatGPT** (`companya@email.com`):
  - **12-month task (`generate_sales_report` + `get_report_status`):** Both clients rendered the `TaskStatus` widget progressing from `queued` (`working`) to `completed` (`100%`).
  - **18-month task (`input_required`):** Both clients paused in `input_required` at stage `await-large-report-confirm`, displaying **Confirm & Continue** and **Cancel Report** controls and explaining why confirmation is required before running a >12-month workflow.
  - **Client support observation (`2026-12-12`):** Claude and ChatGPT invoked `generate_sales_report` and polled progress/confirmation through the `TaskStatus` widget and `get_report_status` fallback tools while native `tasks/*` UI support continues rolling out.

## Screenshots

- Claude:
  - `claude.png`: 12-month `generate_sales_report` (`working`, 10%) progressing to `get_report_status` (`completed`, 100%) in the `TaskStatus` widget.
  - `claude-2.png`: 18-month report (`rpt_24a5ebc16b4b`) paused in `input_required` (`await-large-report-confirm`, 10% -> 20%) with **Confirm & Continue** / **Cancel Report** buttons.
  - `claude-3.png`: Claude explaining the `input_required` pause and waiting for explicit confirmation.
  - `claude-4.png`: Claude custom connector settings (`https://learn-mcp-step-14.otc-usman.workers.dev/mcp`, 27 tools connected).
- ChatGPT:
  - `chatgpt.png`: 12-month `generate_sales_report` + `get_report_status` (`rpt_6b76ce3d168b`) completing to 100% in the `TaskStatus` widget.
  - `chatgpt-2.png`: 18-month report (`rpt_7c233a295b3e`) paused in `input_required` with confirmation/cancel widget controls.
  - `chatgpt-3.png`: Final completed Workflow status table (`completed` / `complete`, `rpt_6b76ce3d168b`).
  - `chatgpt-4.png`: ChatGPT plugin details (`step-14`, `companya@email.com`, `https://learn-mcp-step-14.otc-usman.workers.dev/mcp`).

## Reflection

- **What I learned:** Wrapping a multi-step Cloudflare Workflow inside the MCP Tasks protocol separates protocol-level polling/cancellation (`tasks/get`, `tasks/cancel`, `tasks/update`) from durable server execution, while a lightweight widget + polling fallback keeps the UX working in clients before native `tasks/*` UI ships everywhere.
- **What was hard and how I got past it:** `@modelcontextprotocol/server@2.4.0` validates `tools/call` results strictly against standard `CallToolResult` schemas and types `tasks/*` as draft methods, so registering explicit Zod-validated `server.server.setRequestHandler` handlers for `tasks/*` while returning structured task metadata on `generate_sales_report` satisfied both native Tasks clients and widget hosts.
- **What I will learn next on my own:** Building real-time event streaming in Step 15 (MCP Events) to push task/import updates instead of client polling.
