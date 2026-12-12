Live URL: https://learn-mcp-step-01.otc-usman.workers.dev/mcp

# Step 01 Notes: Hello World Remote MCP Server

Done when: `learn-mcp-step-01` is deployed to `https://learn-mcp-step-01.otc-usman.workers.dev/mcp`, passes `npm run typecheck` and `npm test` (including 20 concurrent `greet` calls), and calls `greet` and `get_time` in both Claude and ChatGPT.

## What was built

- **Stateless remote MCP server ([src/index.ts](src/index.ts), [src/server.ts](src/server.ts))**: Serves Streamable HTTP at `/mcp` via Cloudflare's `createMcpHandler` (`agents/mcp/server`) created once at module level, with a `createServer()` factory that builds a fresh `@modelcontextprotocol/server` v2 `McpServer` for every request. Also exposes `GET /health` for quick uptime checks.
- **Typed, annotated tools with structured output**:
  - `greet` ([src/tools/greet.ts](src/tools/greet.ts)): Validates a required trimmed `name` (`1..100` chars) with Zod 4 (`z.object(...)`), declares `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and returns both a text greeting and `structuredContent`.
  - `get_time` ([src/tools/get-time.ts](src/tools/get-time.ts)): Accepts an optional IANA `timezone` (defaults to `UTC`), formats the current time via `Intl.DateTimeFormat`, declares `readOnlyHint: true`, and returns a recoverable `isError: true` message if the timezone is invalid.
- **Workers runtime tests ([test/server.test.ts](test/server.test.ts), [vitest.config.ts](vitest.config.ts))**: 9 Vitest tests running inside `workerd` (`@cloudflare/vitest-plugin`) verifying `/health` & `404`, tool discovery and annotations, `greet` & `get_time` outputs, invalid timezone and blank-name errors, untrusted `Origin` rejection (`403`), legacy `initialize` compatibility, and 20 concurrent `greet` requests without cross-caller leakage.

## Choices made

- **Per-request `McpServer` factory vs. module-level server**: Cloudflare Workers reuse an isolate across concurrent requests. Keeping `createMcpHandler` at module level while constructing `McpServer` inside `createServer()` on every request prevents shared transport/session state across concurrent callers and matches the 2026-07-28 stateless MCP spec.
- **UTC `compatibility_date` (`2026-12-08`)**: Set in UTC rather than PKT (`+05:00`) so Wrangler never rejects a future compatibility date; Node.js compatibility is enabled by default for dates from `2026-08-04` onward, so no `nodejs_compat` flag is needed.
- **TypeScript 7 (`noEmit`) + `wrangler types`**: `tsc` checks strict types against `./worker-configuration.d.ts` and `@types/node`, while Wrangler bundles with esbuild.

## How to run, test, and deploy

Run from `step-01-hello-world/`:

```bash
npm install
npm run typecheck   # Runs wrangler types && tsc (TypeScript 7, noEmit)
npm test            # Runs 9 Vitest tests inside Cloudflare workerd
npm run dev         # Starts local server at http://localhost:8787/mcp
npm run deploy      # Deploys to https://learn-mcp-step-01.otc-usman.workers.dev
```

## Verification evidence

- **Deployed endpoint**: `https://learn-mcp-step-01.otc-usman.workers.dev/mcp` (health check at `/health`).
- **Claude**: [claude.png](claude.png) shows Claude calling `greet` and `get_time` (`Asia/Karachi`); [claude-2.png](claude-2.png) shows the connected custom connector (`get_time`, `greet`) at `https://learn-mcp-step-01.otc-usman.workers.dev/mcp`.
- **ChatGPT**: [chatgpt.png](chatgpt.png) shows ChatGPT calling `greet` and `get_time` (`Asia/Karachi`); [chatgpt-2.png](chatgpt-2.png) shows the connected `Step-1` app settings.

## Reflection

- **What I learned:** Under the 2026-07-28 MCP spec and Cloudflare Workers, `createMcpHandler` can live at module scope, but `McpServer` must be created fresh per request inside the factory so concurrent requests in the same isolate never share state.
- **What was hard and how I got past it:** Testing `exports.default.fetch` in Vitest initially returned `403` because `agents`' host-header validation requires a `Host` header (and Wrangler checks `compatibility_date` in UTC, not local PKT time); setting `Host: "localhost"` in the test helper and using the UTC date resolved both.
- **What I will learn next on my own:** Study tool descriptions, input/output schemas, annotations, and Cloudflare Workers KV in Step 02 (`step-02-tool-design`) and the companion book lesson 17.2.
