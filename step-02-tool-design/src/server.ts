import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNoteTool } from "./tools/create-note.js";
import { registerDeleteNoteTool } from "./tools/delete-note.js";
import { registerGetNoteTool } from "./tools/get-note.js";
import { registerListNotesTool } from "./tools/list-notes.js";

/**
 * Creates a fresh stateless McpServer instance for a single HTTP request.
 *
 * Notes are stored in the `NOTES` Workers KV binding (never in module memory)
 * so every Worker isolate sees the same shared state.
 */
export function createServer(env: Env): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-02",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom account notes server. Use list_notes to browse note summaries, get_note to read a note's full body, create_note to save a new account note, and delete_note to permanently remove a note.",
    },
  );

  registerListNotesTool(server, env.NOTES);
  registerGetNoteTool(server, env.NOTES);
  registerCreateNoteTool(server, env.NOTES);
  registerDeleteNoteTool(server, env.NOTES);

  return server;
}
