import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { VerifiedCaller } from "../auth/better-auth.js";
import {
  formatMissingNoteError,
  NoteIdSchema,
  parseNoteRecord,
  scopedNoteKey,
} from "../notes/types.js";

const DeleteNoteInputSchema = z.object({
  id: NoteIdSchema.describe(
    "The unique ID of your note to permanently delete. Call list_notes first if you need to confirm the ID.",
  ),
});

const DeleteNoteOutputSchema = z.object({
  deleted: z.boolean().describe("True when the note was deleted from Workers KV."),
  id: z.string().describe("ID of the deleted note."),
  account: z.string().describe("Account associated with the deleted note."),
  title: z.string().describe("Title of the deleted note."),
});

/**
 * Deletes one note scoped strictly to the verified caller (`orgId` + `userId`).
 */
export function registerDeleteNoteTool(
  server: McpServer,
  notesKv: KVNamespace,
  caller: VerifiedCaller,
  onResourcesChanged?: () => void,
): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete Account Note",
      description:
        "Permanently delete one of your Stockroom customer account notes by its ID. Only deletes notes owned by the signed-in user in their current company. Do NOT use this to read or create notes.",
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
      const key = scopedNoteKey(caller, id);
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
