import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * DELIBERATELY BAD TOOL EXAMPLE — DO NOT REGISTER ON THE LIVE SERVER.
 *
 * Kept in this file for Step 02 comparison against the well-designed
 * `list_notes`, `get_note`, `create_note`, and `delete_note` tools.
 *
 * Anti-patterns demonstrated here:
 * 1. Vague name (`do_note`) that fails search-on-demand keyword matching.
 * 2. Almost empty description with no guidance on when to use or avoid it.
 * 3. Combines read, create, and delete in one tool, preventing safe annotations.
 * 4. Loose schema (`z.string()`, `z.record(...)`) with no enums, lengths, or `.describe()`.
 * 5. Module-level `Map` loses notes across Worker isolates and restarts.
 * 6. Throws opaque `Error` instead of returning a recoverable `{ isError: true }` result.
 * 7. Returns raw JSON string without `structuredContent` or `outputSchema`.
 */
const inMemoryNotes = new Map<string, Record<string, unknown>>();

export function registerBadNoteTool(server: McpServer): void {
  server.registerTool(
    "do_note",
    {
      description: "Manage notes.",
      inputSchema: z.object({
        action: z.string(),
        id: z.string().optional(),
        data: z.record(z.string(), z.unknown()).optional(),
      }),
    },
    async ({ action, id, data }) => {
      if (action === "list") {
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(Array.from(inMemoryNotes.entries())),
            },
          ],
        };
      }

      if (action === "get") {
        if (!id || !inMemoryNotes.has(id)) {
          throw new Error("ERR_404");
        }
        return {
          content: [{ type: "text", text: JSON.stringify(inMemoryNotes.get(id)) }],
        };
      }

      if (action === "create") {
        const newId = String(inMemoryNotes.size + 1);
        inMemoryNotes.set(newId, data ?? {});
        return { content: [{ type: "text", text: "ok" }] };
      }

      if (action === "delete") {
        if (!id || !inMemoryNotes.delete(id)) {
          throw new Error("ERR_404");
        }
        return { content: [{ type: "text", text: "ok" }] };
      }

      throw new Error("bad action");
    },
  );
}
