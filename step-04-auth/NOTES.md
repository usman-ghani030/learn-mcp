Live URL: https://learn-mcp-step-04.otc-usman.workers.dev/mcp

# Step 04 Notes: Adding Authorization with Better Auth and D1

Done when: `learn-mcp-step-04` is deployed to `https://learn-mcp-step-04.otc-usman.workers.dev/mcp` with its own D1 auth database (`learn-mcp-step-04-auth`) and KV namespace (`learn-mcp-step-04-notes`), passes `npm run typecheck` and `npm test`, and Claude and ChatGPT sign in through OAuth and read/write only their own notes.

## What was built

- **Better Auth + Cloudflare D1 ([src/auth/better-auth.ts](src/auth/better-auth.ts), [src/auth/config.ts](src/auth/config.ts), [migrations/0001_better_auth.sql](migrations/0001_better_auth.sql))**:
  - Uses `@better-auth/mcp` (`mcp()`), `@better-auth/cimd` (`cimd()` with `metadataProfile: "mcp-2026-07-28"`), `jwt()`, and `organization()` backed by Cloudflare D1 (`AUTH_DB`, `id: ac765e0d-db94-4e0a-9727-9da9835d1fa6`).
  - Serves RFC 9728 protected-resource metadata (`/.well-known/oauth-protected-resource/mcp`) and RFC 8414 authorization-server metadata (`/.well-known/oauth-authorization-server`).
  - Creates a personal company (tenant) with `admin` role on a user's first sign-up, binds the selected `org_id` into the signed access token via `customAccessTokenClaims`, and re-checks live company membership + role in D1 on every `/mcp` call (`resolveVerifiedCaller`).
- **OAuth UI routes ([src/auth/pages.ts](src/auth/pages.ts))**: Serves `/login` (email/password sign-in and account creation), `/select-company`, and `/consent` (Allow/Deny).
- **Safe CIMD fetcher ([src/auth/cimd-fetch.ts](src/auth/cimd-fetch.ts))**: Uses `validateClientIdUrl` + `redirect: "manual"`, refuses `301`/`302`/`303`/`307`/`308` redirects, and lets `304 Not Modified` pass through for `If-None-Match` cache revalidation.
- **Per-user, per-company notes & admin check ([src/notes/types.ts](src/notes/types.ts), [src/tools/*.ts](src/tools/), [src/resources/notes.ts](src/resources/notes.ts))**:
  - Every KV key is prefixed with `org:<orgId>:user:<userId>:note:<noteId>` resolved strictly from the verified token and D1 membership, never from tool arguments.
  - Added `list_company_members` ([src/tools/list-company-members.ts](src/tools/list-company-members.ts)), which rejects non-admins (`member`) with a `Forbidden (403)` tool error.
- **Zod bundling alias ([wrangler.jsonc](wrangler.jsonc))**: Aliases `"zod/v4"` to `"zod"` so Wrangler/esbuild bundles a single copy of Zod across `@modelcontextprotocol/server`, `better-auth`, and `zod`.

## Client registration: CIMD vs. DCR

- **Client ID Metadata Documents (CIMD)** (`client_id_metadata_document_supported: true`) is preferred under the 2026-07-28 MCP spec and used by clients such as ChatGPT (`https://chatgpt.com/oauth/client.json`), where the client's HTTPS URL *is* its `client_id`.
- **Dynamic Client Registration (DCR)** (`/api/auth/oauth2/register`) is kept enabled (`allowDynamicClientRegistration: true`) as the spec-allowed compatibility fallback for clients that still register dynamically.

## Commands

Run from `step-04-auth/`:

```bash
npm install
npm run typecheck   # Runs wrangler types && tsc (TypeScript 7, noEmit)
npm test            # Runs Vitest in Cloudflare workerd (OAuth PKCE, isolation, role, CIMD)
npm run dev         # Local Worker at http://localhost:8787 (reads .dev.vars)
npm run deploy      # Deploys to https://learn-mcp-step-04.otc-usman.workers.dev
```

## Verification evidence

- **Deployed endpoint**: `https://learn-mcp-step-04.otc-usman.workers.dev/mcp` (D1 `learn-mcp-step-04-auth` + KV `learn-mcp-step-04-notes`).
- **Claude ([claude.png](claude.png), [claude-2.png](claude-2.png))**: Signed in through `/login`, authorized the connector (`Authorization: Sign-in required`), and verified Read-only tools (`get_note`, `list_company_members`, `list_notes`) and Write/delete tools (`create_note`, `delete_note`) at `https://learn-mcp-step-04.otc-usman.workers.dev/mcp`.
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png))**: Connected via CIMD (`https://chatgpt.com/oauth/client.json` shown on `/consent`), signed in as `stockroom@mail.com`, and connected `step 04` to `https://learn-mcp-step-04.otc-usman.workers.dev/mcp`.

## Project Defence Video

- Link: [add your unlisted YouTube / Loom / Google Drive link here before tagging step-04-done]

## Practice

<!-- Write your answers before opening the README answers, e.g.:
Practice: 1 B, 2 C, ...
-->

## Reflection

- **What I learned:** Combining `@better-auth/mcp`, `@better-auth/cimd`, `jwt()`, and `organization()` on Cloudflare D1 lets both Claude and ChatGPT sign users in via OAuth 2.1, while resolving `org_id` + `userId` from the verified token and re-checking live D1 membership on every `/mcp` call keeps each company's data and admin tools strictly isolated.
- **What was hard and how I got past it:** Mounting root `/.well-known/oauth-authorization-server` alongside Better Auth's `/api/auth` basePath, enabling unauthenticated DCR fallback (`allowUnauthenticatedClientRegistration: true`), and auto-selecting a new user's personal organization on first sign-up so OAuth flows smoothly straight to `/consent`; testing the full PKCE flow in `workerd` caught each edge case before deploying.
- **What I will learn next on my own:** Study relational database design, 1NF/2NF/3NF normalization, and parameterized Postgres queries in Neon for Step 05 (`step-05-relational-databases`) and book chapter 19.
