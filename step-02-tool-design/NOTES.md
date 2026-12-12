Live URL: https://learn-mcp-step-02.otc-usman.workers.dev/mcp

# Step 02 Notes: Designing Good Tools

Done when: `learn-mcp-step-02` is deployed to `https://learn-mcp-step-02.otc-usman.workers.dev/mcp` with its own Workers KV namespace (`NOTES`), passes `npm run typecheck` and `npm test`, and Claude and ChatGPT choose `list_notes`, `get_note`, `create_note`, and `delete_note` accurately from natural prompts.

## What was built

- **Stateless KV-backed MCP server ([src/index.ts](src/index.ts), [src/server.ts](src/server.ts), [wrangler.jsonc](wrangler.jsonc))**: Serves Streamable HTTP at `/mcp` via `createMcpHandler` (`agents/mcp/server`) once at module level, calling `createServer(env)` per request against the `NOTES` Workers KV namespace (`id: d0ca6016e3934840902ad4f4d783e019`), plus `GET /health`.
- **Dedicated Stockroom account notes toolset ([src/notes/types.ts](src/notes/types.ts), `src/tools/*.ts`)**:
  - `list_notes` ([src/tools/list-notes.ts](src/tools/list-notes.ts)): `readOnlyHint: true` — returns paginated note summaries (`limit` 1..50, `cursor`, optional `category` filter) using KV key metadata so full bodies stay out of context.
  - `get_note` ([src/tools/get-note.ts](src/tools/get-note.ts)): `readOnlyHint: true` — retrieves one note's full body by `id`, marks the returned payload as `untrusted_user_note` data (not instructions), and returns a recoverable `isError: true` message when missing.
  - `create_note` ([src/tools/create-note.ts](src/tools/create-note.ts)): `readOnlyHint: false`, `destructiveHint: false` — validates `account`, `title`, `body`, and `category` (`call` | `order` | `follow_up` | `general`) with Zod 4, writes the record + summary metadata to `env.NOTES`, and returns the generated `note_...` ID.
  - `delete_note` ([src/tools/delete-note.ts](src/tools/delete-note.ts)): `readOnlyHint: false`, `destructiveHint: true` — checks existence first, removes the note from `env.NOTES`, and returns structured confirmation.
- **Bad vs. good design comparison ([src/tools/bad-note-tool.example.ts](src/tools/bad-note-tool.example.ts), [TOOL-COMPARISON.md](TOOL-COMPARISON.md))**: Contrasts an unregistered overloaded `do_note` tool (vague name, loose schema, module-level `Map`, thrown errors) against the four dedicated tools.
- **Workers runtime tests ([test/server.test.ts](test/server.test.ts), [vitest.config.ts](vitest.config.ts))**: 6 Vitest tests running inside `workerd` (`@cloudflare/vitest-plugin`) verifying `/health` & `404`, tool annotations, KV create/list/get/delete lifecycle, cursor pagination, recoverable `isError: true` errors, and 10 concurrent `create_note` calls.

## Choices made

- **Separate read/write/delete tools with annotations**: Splitting `list_notes`, `get_note`, `create_note`, and `delete_note` lets hosts separate safe reads from mutating/destructive calls — visible directly in Claude's connector overview ([claude-2.png](claude-2.png)), which groups `get_note, list_notes` under *Read-only tools* and `create_note, delete_note` under *Write/delete tools*.
- **Workers KV metadata for pagination**: Storing summary fields in KV key metadata avoids N+1 `KV.get()` calls during `list_notes` and keeps full note bodies out of list responses.
- **Workers KV instead of module-level memory**: Persisting notes in `env.NOTES` keeps state shared across Worker isolates and clients (eventual consistency across regions is acceptable for account notes).

## How to run, test, and deploy

Run from `step-02-tool-design/`:

```bash
npm install
npm run typecheck   # Runs wrangler types && tsc (TypeScript 7, noEmit)
npm test            # Runs 6 Vitest tests inside Cloudflare workerd
npm run dev         # Starts local server at http://localhost:8787/mcp
npm run deploy      # Deploys to https://learn-mcp-step-02.otc-usman.workers.dev
```

## Verification evidence

- **Deployed endpoint**: `https://learn-mcp-step-02.otc-usman.workers.dev/mcp`
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png))**: Connected `step-02` and ran natural prompts to save the Karachi Foods note (`note_8a01dd1809dd`) and list saved customer notes.
- **Claude ([claude.png](claude.png), [claude-2.png](claude-2.png))**: Connected `https://learn-mcp-step-02.otc-usman.workers.dev/mcp`, created the Lahore Foods note (`note_e67f31a8b877`), and listed both `note_8a01dd1809dd` (created from ChatGPT) and `note_e67f31a8b877` from shared Workers KV.

## Reflection

- **What I learned:** Splitting reads, creates, and deletes into separate tools with accurate `readOnlyHint`/`destructiveHint` annotations, tight Zod 4 schemas, and KV metadata pagination directly controls how Claude and ChatGPT classify permissions and select the right tool.
- **What was hard and how I got past it:** Creating and wiring a dedicated `NOTES` KV namespace ID in `wrangler.jsonc` so Step 02 stays isolated from Step 01, and verifying cross-client KV persistence; running `wrangler kv namespace create NOTES`, updating `wrangler.jsonc`, and testing from both ChatGPT and Claude confirmed shared state works end to end.
- **What I will learn next on my own:** Study MCP Resources and Prompts (and when to use them versus tools) in Step 03 (`step-03-resources-and-prompts`) and the companion book chapters.
