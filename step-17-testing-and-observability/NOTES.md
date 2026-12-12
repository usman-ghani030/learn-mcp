# Step 17 Notes — Testing, Evals & Observability (`learn-mcp-step-17`)

## Deployment & Endpoints

- **Worker URL:** `https://learn-mcp-step-17.otc-usman.workers.dev`
- **MCP Endpoint:** `https://learn-mcp-step-17.otc-usman.workers.dev/mcp`
- **Health Check:** `https://learn-mcp-step-17.otc-usman.workers.dev/health` (`observabilityEnabled: true`, `securityHardened: true`)
- **OAuth Metadata:** `https://learn-mcp-step-17.otc-usman.workers.dev/.well-known/oauth-authorization-server`
- **Architecture Boundaries:** `ARCHITECTURE.md` (enforced by `scripts/check-architecture.sh`)
- **Observability Runbook:** `OBSERVABILITY.md`

## What I Built

1. **Vitest Workers Runtime Unit & Integration Suites (`test/unit.test.ts`, `test/integration.test.ts` + Step 14–16 suites):**
   - Runs inside `@cloudflare/vitest-plugin` against real Workers KV, D1, and `UserState` Durable Objects, testing cross-tenant isolation, MCP tool/resource handlers, security guards, events outbox, and workflows.
2. **30-Prompt Eval Suite & Tool-Set Review (`evals/prompts.json`, `evals/run-evals.ts`, `evals/results.md`):**
   - Two-part `npm run evals` runner: (1) choice-only eval against staging `tools/list` using Claude API `tool_use` blocks (no writes executed), and (2) read-only live MCP connector pass (`mcp_servers`).
   - Reviewed the complete 28-tool set for overlap (`get_sales_summary` vs `answer_business_question`, `generate_sales_report` vs `start_sales_report`, `create_order` vs `add_to_draft` + `submit_draft`).
   - Under [The Quratulain Zero-Cost AI Workflow](../docs/quratulain-zero-cost-ai-workflow.md), when `ANTHROPIC_API_KEY` has no API credits, all 30 prompts are tested manually across `claude.ai`, `Claude Desktop`, and `ChatGPT` and recorded in `evals/results.md`.
3. **Structured Observability & Custom Spans (`src/observability/telemetry.ts`, `wrangler.jsonc`, `OBSERVABILITY.md`):**
   - Enabled Workers Logs (`invocation_logs: true`) and Traces (`head_sampling_rate: 1`) in `wrangler.jsonc`.
   - `instrumentServerTools` logs every tool call as structured JSON (`tool`, `orgId`, `userId`, `durationMs`, `outcome`, `errorType`, `traceId`) without secrets or PII, and `withSpan` traces `http.mcp`, `db.tenant_tx`, `queue.events_publish`, and `workflow.sales_report`.
4. **Architecture Boundary Enforcement & CI (`ARCHITECTURE.md`, `scripts/check-architecture.sh`, `.github/workflows/ci.yml`):**
   - Self-contained CI workflow runs `npm run typecheck`, `npm run arch:check`, and `npm test` on every push (copy `.github/workflows/ci.yml` into repo root `.github/workflows/` when enabling GitHub Actions on push).

## Architecture Check Deliberate Violation Output

Inserted a temporary `import { Client } from "pg";` inside `src/tools/list-orders.ts`, ran `bash scripts/check-architecture.sh`, observed the failure below, and reverted the temporary edit immediately:

```text
FAIL [rule-db-driver]: Direct 'pg' import or set_config found outside src/tenant/router.ts:
src/tools/list-orders.ts:3:import { Client } from "pg";
```

## Verification

- Built widget bundles (`tsx widgets/build-widgets.ts`).
- Applied local and remote D1 migrations (`0001_better_auth.sql`, `0002_tenants.sql`) on `learn-mcp-step-17-auth`.
- Ran `wrangler types` and `tsc --noEmit` — zero TypeScript errors.
- Ran `bash scripts/check-architecture.sh` cleanly AND verified deliberate violation detection.
- Ran `vitest run` (`test/unit.test.ts`, `test/integration.test.ts`, `test/security.test.ts`, `test/events.test.ts`, `test/tasks.test.ts`) in `@cloudflare/vitest-plugin` runtime.
- Verified live `GET /health` (`observabilityEnabled: true`), `GET /.well-known/oauth-authorization-server`, and `POST /mcp` (`401`).

## Screenshots

- Claude: `claude.png` (add screenshots showing evals / tool trace after testing)
- ChatGPT: `chatgpt.png` (add screenshot after testing)

## Reflection

- **What I learned:** Code tests confirm handlers work, evals catch silent tool-selection regressions when descriptions change, and architecture scripts stop coding agents from bypassing tenant or database boundaries.
- **What was hard and how I got past it:** Instrumenting all 28+ tools uniformly without copying logging code into every file was solved cleanly by wrapping `server.registerTool` inside `instrumentServerTools` at server creation time.
- **What I will learn next on my own:** Hardening the production deploy checklist and cross-client testing discipline in Step 18.
