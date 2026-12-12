import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  formatMissingNoteError,
  NoteIdSchema,
  noteKey,
  parseNoteRecord,
} from "../notes/types.js";

const DeleteNoteInputSchema = z.object({
  id: NoteIdSchema.describe(
    "The unique ID of the note to permanently delete. Call list_notes first if you need to confirm the ID.",
  ),
});

const DeleteNoteOutputSchema = z.object({
  deleted: z.boolean().describe("True when the note was deleted from Workers KV."),
  id: z.string().describe("ID of the deleted note."),
  account: z.string().describe("Account associated with the deleted note."),
  title: z.string().describe("Title of the deleted note."),
});

/**
 * Registers the `delete_note` tool to remove an existing note from Workers KV
 * and emit `notifications/resources/list_changed` via the handler notifier.
 */
export function registerDeleteNoteTool(
  server: McpServer,
  notesKv: KVNamespace,
  onResourcesChanged?: () => void,
): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete a Stockroom customer account note by its ID from Workers KV. Use list_notes or get_note first to confirm the exact ID before deleting. Do NOT use this to read or create notes.",
      inputSchema: DeleteNoteInputSchema,
      outputSchema: DeleteNoteOutputSchema,
      annotations: {
        title: "Delete Account Note",
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      const key = noteKey(id);
      const existing = parseNoteRecord(await notesKv.get(key));

      if (!existing) {
        return formatMissingNoteError(id);
      }

      await notesKv.delete(key);
      onResourcesChanged?.();

      const output = {
        deleted: true,
        id: existing.id,
        account: existing.account,
        title: existing.title,
      };

      return {
        content: [
          {
            type: "text",
            text: `Deleted note ${existing.id} (${existing.account} — "${existing.title}").`,
          },
        ],
        structuredContent: output,
      };
    },
  );
}
