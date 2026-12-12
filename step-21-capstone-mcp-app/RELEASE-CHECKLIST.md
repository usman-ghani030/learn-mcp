# Release & Rollback Checklist (`learn-mcp-step-21`)

1. Run local quality gate:
   - `npm run check` (`build:widgets` + `wrangler types` + `tsc` + `check-architecture.sh` + `vitest run`).
2. Run 25-prompt capstone eval coverage:
   - `npm run eval:capstone`.
3. Apply database & D1 auth migrations before deploying code that references new columns/tables:
   - `npx wrangler d1 migrations apply learn-mcp-step-21-auth --remote`
   - `npm run db:migrate`
4. Deploy to staging, smoke-test `/health`, `/.well-known/oauth-authorization-server`, and 401 gate on `/mcp`, then promote to production.
5. Rollback if error rate or 401/500 spike exceeds threshold:
   - `npx wrangler versions list`
   - `npx wrangler rollback <version-id>`
