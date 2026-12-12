# Threat Model & Security Controls (`Stockroom Inventory`)

## 1. Threat Model

| Asset | Threat | Control |
| --- | --- | --- |
| Neon Postgres inventory & PO tables | Cross-tenant read/write via forgotten `WHERE org_id` | Composite primary/foreign keys `(org_id, ...)` + `ENABLE/FORCE ROW LEVEL SECURITY` scoped to `current_setting('app.tenant_id', true)` + non-superuser `mcp_connector` role |
| OAuth 2.1 tokens & D1 auth sessions | Reused/forged bearer tokens, removed employee still running queued imports | `validateTokenClaims` verifies issuer, `exp`, `sub`, `org_id` + `resolveTenantContext` checks D1 `member` table every request; `resolveInventoryAuthority` re-checks D1 before applying Queue/Workflow jobs |
| High-impact writes (`record_stock_movement`, `cancel_purchase_order`) | Prompt injection or accidental bulk write-off / PO cancellation | `enforceDestructiveConfirmation` enforces MCP elicitation or HMAC-SHA256 sealed `confirmationToken` bound to `(orgId, userId, method, clientId, toolName, argsDigest)` with typed confirmation phrase |
| Supplier notes, item descriptions, policy docs | Indirect prompt injection stored in DB rows or policy chunks | `sanitizeUntrustedText` neutralizes instruction-like tags/markers before returning data to the model; semantic search cites exact `documentId:line` or abstains below `0.52` |
| High-frequency write abuse | Runaway model loop mutating stock or spawning POs | Per-user `UserState` Durable Object sliding-window limit (20 writes/min) |
| Secrets (`BETTER_AUTH_SECRET`, `REQUEST_STATE_HMAC_SECRET`, `DATABASE_URL`) | Leakage in logs or tool outputs | Secrets stored only as Cloudflare Worker Secrets / Hyperdrive; `telemetry.ts` redacts PII/tokens and logs only `orgId`, `userId`, `toolName`, `outcome`, `durationMs` |

## 2. Admin & Audit Guarantees

- `approve_purchase_order` and `list_security_audit_logs` enforce `requireAdminRole(caller)` (`admin` or `owner` in D1 `member`).
- Purchase orders with `totalCents >= 100000` ($1,000+) automatically enter `pending_approval` and cannot skip straight to `sent` or `received` until approved by an admin.
- Audit log entries in `public.security_audit_logs` are readable strictly by admins of that same company.
