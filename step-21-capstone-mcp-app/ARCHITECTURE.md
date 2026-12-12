# Stockroom Inventory Architecture

`learn-mcp-step-21` is a standalone, multi-tenant remote MCP App built on Cloudflare Workers + Neon Postgres (forced RLS) + Better Auth D1 for warehouse stockrooms (`Stockroom Inventory`).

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

## Boundaries enforced by `scripts/check-architecture.sh`

1. Only `src/tenant/router.ts` imports `pg` or calls `set_config('app.tenant_id', ...)`.
2. Only `src/durable-objects/user-state.ts` calls `.idFromName(`.
3. Tool `inputSchema` definitions in `src/tools/` never accept `orgId`, `org_id`, `userId`, or `user_id`.
4. React widgets under `widgets/src/` never use `dangerouslySetInnerHTML`, `innerHTML`, or `eval(`.
5. `src/tools/` never reads `BETTER_AUTH_SECRET` or `REQUEST_STATE_HMAC_SECRET`.
6. No outbound `fetch()` uses `redirect: "follow"`.
