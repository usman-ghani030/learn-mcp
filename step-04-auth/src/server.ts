import { McpServer } from "@modelcontextprotocol/server";
import type { VerifiedCaller } from "./auth/better-auth.js";
import { registerSummarizeNotesPrompt } from "./prompts/summarize-notes.js";
import { registerNoteResources } from "./resources/notes.js";
import { registerCreateNoteTool } from "./tools/create-note.js";
import { registerDeleteNoteTool } from "./tools/delete-note.js";
import { registerGetNoteTool } from "./tools/get-note.js";
import { registerListCompanyMembersTool } from "./tools/list-company-members.js";
import { registerListNotesTool } from "./tools/list-notes.js";

/**
 * Creates a fresh stateless McpServer instance bound to one verified caller.
 * Every tool and resource uses `caller.orgId` + `caller.userId` from the
 * verified token + live D1 membership lookup, never from tool arguments.
 */
export function createServer(
  env: Env,
  caller: VerifiedCaller,
  onResourcesChanged?: () => void,
): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-04",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom authenticated account notes server for ${caller.userName} (${caller.orgName}, role: ${caller.role}). Notes are scoped to your account and company.`,
    },
  );

  registerListNotesTool(server, env.NOTES, caller);
  registerGetNoteTool(server, env.NOTES, caller);
  registerCreateNoteTool(server, env.NOTES, caller, onResourcesChanged);
  registerDeleteNoteTool(server, env.NOTES, caller, onResourcesChanged);
  registerListCompanyMembersTool(server, env.AUTH_DB, caller);

  registerNoteResources(server, env.NOTES, caller);
  registerSummarizeNotesPrompt(server);

  return server;
}
