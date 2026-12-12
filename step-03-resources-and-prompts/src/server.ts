import { McpServer } from "@modelcontextprotocol/server";
import { registerSummarizeNotesPrompt } from "./prompts/summarize-notes.js";
import { registerNoteResources } from "./resources/notes.js";
import { registerCreateNoteTool } from "./tools/create-note.js";
import { registerDeleteNoteTool } from "./tools/delete-note.js";
import { registerGetNoteTool } from "./tools/get-note.js";
import { registerListNotesTool } from "./tools/list-notes.js";

/**
 * Creates a fresh stateless McpServer instance for a single HTTP request.
 *
 * Exposes all three MCP primitives over the same Workers KV store (`env.NOTES`):
 * - Tools (model-controlled): `list_notes`, `get_note`, `create_note`, `delete_note`
 * - Resources (app/user-controlled): `note://{id}` template + list/read
 * - Prompts (user-controlled): `summarize_notes`
 */
export function createServer(
  env: Env,
  onResourcesChanged?: () => void,
): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-03",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom account notes server. Use list_notes, get_note, create_note, and delete_note to manage notes in Workers KV, browse/attach note://{id} resources, or run the summarize_notes prompt.",
    },
  );

  registerListNotesTool(server, env.NOTES);
  registerGetNoteTool(server, env.NOTES);
  registerCreateNoteTool(server, env.NOTES, onResourcesChanged);
  registerDeleteNoteTool(server, env.NOTES, onResourcesChanged);

  registerNoteResources(server, env.NOTES);
  registerSummarizeNotesPrompt(server);

  return server;
}
