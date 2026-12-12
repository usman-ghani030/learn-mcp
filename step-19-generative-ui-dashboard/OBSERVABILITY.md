# Observability & Troubleshooting Guide (`learn-mcp-step-18`)

## 1. Where Telemetry Is Configured

- **`wrangler.jsonc`:** Enables Cloudflare Workers Logs (`observability.logs.enabled: true`, `invocation_logs: true`) and Workers Traces (`observability.traces.enabled: true`, `head_sampling_rate: 1`).
- **`src/observability/telemetry.ts`:**
  - `instrumentServerTools(server, ctx)`: emits one structured JSON line per MCP tool call (`tool`, `orgId`, `userId`, `durationMs`, `outcome`, `errorType`, `traceId`). Never logs tokens, connection strings, or customer PII.
  - `withSpan(spanName, kind, meta, fn)`: wraps boundary crossings across HTTP (`http.mcp`), Neon/Hyperdrive (`db.tenant_tx`), Queues (`queue.events_publish`), and Workflows (`workflow.sales_report`).

## 2. Where to Look When Something Breaks

| Symptom | Where to Look First | Filter / What to Check |
| --- | --- | --- |
| User says a tool timed out or felt slow | Cloudflare Dashboard -> **Workers & Pages -> `learn-mcp-step-18` (or `-staging` / `-prod`) -> Traces / Logs** | Filter by `spanName = "db.tenant_tx"` or `"tool.<name>"`; compare `durationMs` on DB span vs tool span to see if Hyperdrive pooling or Neon branch wake-up caused latency. |
| Model picked the wrong tool after an edit | Run `npm run evals` or check `evals/results.md` | Compare chosen tool vs `expectedTool` on the 30-prompt eval set. Check `tools/list` descriptions for overlapping wording. |
| Unauthorized / 403 error in Claude or ChatGPT | Filter Workers Logs by `outcome = "error"` or query `list_security_audit_logs` | Check `detailSummary` in `public.security_audit_logs`, D1 `member` table (`wrangler d1 execute AUTH_DB --remote`), and OAuth token `aud` / `scopes`. |
| Background CSV import or Event stuck `queued` | Cloudflare Dashboard -> **Queues** (`learn-mcp-step-18-order-imports` / `-events` + `-dlq`) + Workers Logs | Check DLQ depth and Queue consumer logs for `Refused:` (user removed/demoted mid-run) or Neon transient errors. |
| Report workflow stuck in `input_required` or failed | Cloudflare Dashboard -> **Workflows -> `generate-sales-report-step-18`** | Inspect `workflow.sales_report` span + `public.reports` row (`current_step`, `progress_pct`, `error_message`). |

## 3. Sample Structured Log Line

```json
{
  "timestamp": "2026-12-12T14:45:00.000Z",
  "traceId": "req-9a21f4",
  "spanId": "4f8c9a12b3d0e711",
  "spanName": "tool.create_order",
  "kind": "tool",
  "orgId": "org_d90a4c237f3f",
  "userId": "usr_1234",
  "tool": "create_order",
  "durationMs": 142,
  "outcome": "ok"
}
```
