Live URL: https://learn-mcp-step-03.otc-usman.workers.dev/mcp

# Step 03 Notes: Resources and Prompts

Done when: `learn-mcp-step-03` is deployed to `https://learn-mcp-step-03.otc-usman.workers.dev/mcp` with its own `NOTES` KV namespace, exposes notes as `note://{id}` resources + `summarize_notes` prompt alongside the four tools, passes `npm run typecheck` and `npm test` (including `subscriptions/listen` list-changed notifications), and is verified in Claude, ChatGPT, and/or MCP Inspector.

## What was built

- **Resources (`src/resources/notes.ts`)**: Exposes every note in `env.NOTES` via a `ResourceTemplate("note://{id}", { list, complete })`. `resources/list` enumerates every note URI (`note://note_...`), `resources/templates/list` advertises `note://{id}`, `resources/read` returns the note text marked as untrusted user data, and `completion/complete` autocompletes note IDs.
- **Prompt (`src/prompts/summarize-notes.ts`)**: Exposes `summarize_notes` with an optional string `tag` argument (with `completable` suggestions for `call`, `order`, `follow_up`, `general`).
- **List-changed notifications (`src/index.ts`, `src/tools/create-note.ts`, `src/tools/delete-note.ts`)**: Creates `createMcpHandler` once at module scope and calls `mcpHandler.notify.resourcesChanged()` whenever `create_note` or `delete_note` succeeds.
- **Tools preserved (`src/tools/*.ts`)**: `list_notes`, `get_note`, `create_note`, and `delete_note` remain available so clients that only expose tools can still read and manage every note.

## The three MCP primitives — and which primitive each feature uses

| Feature | Primitive | Who controls it | Why it belongs there | Should anything move? |
| --- | --- | --- | --- | --- |
| `create_note`, `delete_note` | **Tool** | Model | Have side effects (write/delete in KV) and accept structured inputs validated by Zod 4. | Keep as tools. |
| `list_notes`, `get_note` | **Tool** | Model | Let the model look up and read notes on demand during a conversation, even in clients that don't expose resources in their UI yet. | Keep as tools alongside resources for cross-client portability. |
| `note://{id}` | **Resource** (template) | Application / User | Read-only data with a stable address (`note://note_...`) that the user or host app can browse and attach directly to a chat. | Keep as resource template; in Step 04+ enforce user/tenant ownership checks inside `resources/read`. |
| `summarize_notes` | **Prompt** | User | A user-triggered message template (e.g. slash command) for a repeatable manager summary workflow. | In Step 10, replace/complement procedural prompts with a **Skill over MCP** (`skill://`) so the model can load the workflow automatically when needed. |

## Why MCP prompts are rarely used today vs. Skills over MCP (Step 10)

- **Prompts** are user-picked slash commands or menu templates: the user must know the prompt exists, trigger it explicitly, and supply string-only arguments. Many clients don't surface MCP prompts prominently (or at all).
- **Skills over MCP** (built in Step 10 using `skill://` resources) put reusable procedures where the **model** discovers and loads them automatically when a task matches, carry richer instructions alongside supporting files, and work consistently across clients that support tools/resources.

## Why `notifications/resources/list_changed` reaches only open `subscriptions/listen` streams on the same handler

`createMcpHandler` uses an in-memory `ServerEventBus` (`InMemoryServerEventBus`). Each Worker isolate holds only the `subscriptions/listen` SSE streams currently open on that handler instance. When `create_note` or `delete_note` runs on the same instance, `mcpHandler.notify.resourcesChanged()` pushes `notifications/resources/list_changed` to those open streams immediately; clients on other isolates or without an open stream simply pick up the latest list on their next `resources/list` call. For Step 03's single-user demo this is sufficient (no distributed pub/sub needed yet).

### Watch the notification arrive locally with two `curl` commands

Start `npm run dev`, then in **Terminal 1** keep a `subscriptions/listen` SSE stream open:

```bash
curl -N -X POST http://localhost:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2026-07-28" \
  -H "Mcp-Method: subscriptions/listen" \
  -d '{"jsonrpc":"2.0","id":"sub-1","method":"subscriptions/listen","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{}},"notifications":{"resourcesListChanged":true}}}'
```

In **Terminal 2**, create a note while Terminal 1 is open (Terminal 1 prints `notifications/resources/list_changed`):

```bash
curl -X POST http://localhost:8787/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":"call-1","method":"tools/call","params":{"name":"create_note","arguments":{"account":"Karachi Foods","title":"Weekly check-in","body":"Need updated price sheet.","category":"call"}}}'
```

## Client support & verification evidence (Claude, ChatGPT, and MCP Inspector)

- **Deployed endpoint**: `https://learn-mcp-step-03.otc-usman.workers.dev/mcp` (KV namespace `learn-mcp-step-03-notes`, ID `64e4a6608af4400fae72d13fb64f9dc0`).
- **Claude ([claude.png](claude.png), [claude-2.png](claude-2.png))**: Connected `https://learn-mcp-step-03.otc-usman.workers.dev/mcp` and verified creating and reading back `note_746e7ed1b7f4` for Karachi Foods. Supports attaching resources (`note://{id}`) and running prompts (`summarize_notes`) alongside tools.
- **ChatGPT ([chatgpt.png](chatgpt.png), [chatgpt-2.png](chatgpt-2.png))**: Connected `step 03` (`https://learn-mcp-step-03.otc-usman.workers.dev/mcp`) and verified creating `note_8352851457df` for Karachi Foods. ChatGPT's custom MCP connector UI focuses on tools rather than surfacing raw MCP resources/prompts directly, so keeping `list_notes` and `get_note` ensures full cross-client parity.
- **MCP Inspector ([inspector-resources.png](inspector-resources.png), [inspector-prompt.png](inspector-prompt.png))**: Connected directly to `learn-mcp-step-03`, verified `resources/list` (`URIs (2)`), `resources/templates/list` (`Stockroom Account Note`), `resources/read` (`note://note_8352851457df`), and `prompts/get` (`Summarize Account Notes`), alongside `workerd` integration tests covering `subscriptions/listen` (`notifications/resources/list_changed`).

## Practice

<!-- Write your answers before opening the README answers, e.g.:
Practice: 1 D, 2 A, ...
-->

## Reflection

- **What I learned:** Tools are model-controlled, resources (`note://{id}`) are application/user-controlled data addresses, and prompts (`summarize_notes`) are user-triggered templates — and keeping tools alongside resources guarantees every client can reach the same data even when a host doesn't surface prompts/resources in its UI.
- **What was hard and how I got past it:** Testing MCP 2026-07-28 `subscriptions/listen` SSE notifications required both the `Mcp-Method: subscriptions/listen` header and `io.modelcontextprotocol/protocolVersion` + `io.modelcontextprotocol/clientCapabilities` in `_meta`, plus reading SSE chunks incrementally instead of cloning the infinite stream to text; verifying against `wrangler dev` and `workerd` tests resolved it cleanly.
- **What I will learn next on my own:** Study Better Auth (`@better-auth/mcp`, `@better-auth/cimd`, `organization`, and D1) and OAuth 2.1 resource-server discovery for Step 04 (`step-04-auth`) in book chapter 18.
