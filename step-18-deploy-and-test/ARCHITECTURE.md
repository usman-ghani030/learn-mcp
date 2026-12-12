# Architecture Boundaries (`learn-mcp-step-18`)

Because coding agents implement most changes from here forward, every pull request must stay inside these hard architectural boundaries. Never modify a rule here and the code it governs in the same commit.

## 1. Enforced Boundaries

| Rule ID | Boundary | Allowed Owners | Forbidden Elsewhere |
| --- | --- | --- | --- |
| `rule-db-driver` | Only the tenant router opens Postgres transactions (`pg` Client, `BEGIN`, `set_config('app.tenant_id', ...)`). | `src/tenant/router.ts` (and offline CLI migration/seed scripts under `db/`) | `src/tools/`, `src/resources/`, `src/queues/`, `src/workflows/`, `src/tasks/`, `widgets/` |
| `rule-tenant-keys` | Durable Object naming (`idFromName` / `tenantUserObjectName`) and tenant KV keys (`tenantKey`) are constructed centrally. | `src/tenant/context.ts`, `src/durable-objects/user-state.ts` (`getUserStateStub`), `src/events/subscriber-index.ts` | Direct `.idFromName(...)` calls in `src/tools/` or `src/queues/` |
| `rule-no-caller-tenant-args` | Tool `inputSchema`s never accept `orgId`, `org_id`, `userId`, or `user_id` — identity comes only from OAuth `TenantContext`. | `src/tenant/context.ts` | Any `orgId:` / `org_id:` / `userId:` / `user_id:` field inside tool input schemas in `src/tools/` |
| `rule-secrets-isolation` | Raw auth/HMAC secret env bindings (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`) stay out of tool modules. | `src/auth/`, `src/security/`, `src/index.ts` | `src/tools/`, `widgets/` |
| `rule-widget-xss` | React MCP App widgets rely on JSX auto-escaping and never inject raw HTML or `eval`. | `widgets/src/` JSX rendering | `dangerouslySetInnerHTML`, `.innerHTML`, `eval(` anywhere in `widgets/src/` |
| `rule-webhook-redirects` | Outbound webhook fetches must never enable `redirect: "follow"`. | `src/events/webhook.ts` (`redirect: "manual"`) | `redirect: "follow"` in `src/` |

## 2. Automated Enforcement (`scripts/check-architecture.sh`)

Run locally or in CI:

```bash
npm run arch:check
```

The checker fails with exit code `1` (printing the rule ID, file, and line number) if any boundary is crossed or if a required folder is missing. It covers structural imports and token patterns; semantic business logic and RLS policy correctness are covered by `npm test` (`@cloudflare/vitest-plugin`).
