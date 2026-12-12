import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  generateNoteId,
  NoteCategorySchema,
  noteKey,
  type NoteRecord,
  NoteRecordSchema,
  noteResourceUri,
  type NoteSummary,
} from "../notes/types.js";

const CreateNoteInputSchema = z.object({
  account: z
    .string()
    .trim()
    .min(1, "Account name must not be empty.")
    .max(100, "Account name must be 100 characters or fewer.")
    .describe("Customer or distributor account name, e.g. 'Karachi Foods'."),
  title: z
    .string()
    .trim()
    .min(1, "Title must not be empty.")
    .max(120, "Title must be 120 characters or fewer.")
    .describe("Short title summarizing the note, e.g. 'Price list request'."),
  body: z
    .string()
    .trim()
    .min(1, "Note body must not be empty.")
    .max(4000, "Note body must be 4000 characters or fewer.")
    .describe(
      "Full note text, e.g. 'Called Ali at Karachi Foods, wants a price list on Friday.'",
    ),
  category: NoteCategorySchema.default("general").describe(
    "Note category: 'call', 'order', 'follow_up', or 'general'. Defaults to 'general'.",
  ),
});

const CreateNoteOutputSchema = z.object({
  note: NoteRecordSchema.describe("The newly saved account note with its generated ID."),
  resourceUri: z
    .string()
    .describe("MCP resource URI where this note can also be read."),
});

/**
 * Registers the `create_note` tool to persist a new account note in Workers KV
 * and emit `notifications/resources/list_changed` via the handler notifier.
 */
export function registerCreateNoteTool(
  server: McpServer,
  notesKv: KVNamespace,
  onResourcesChanged?: () => void,
): void {
  server.registerTool(
    "create_note",
    {
      title: "Create Account Note",
      description:
        "Create and save a new Stockroom customer account note in Workers KV. Returns the generated note ID and resource URI for future lookups. Use this when the user wants to record, log, or save a new account note. Do NOT use this to read or delete notes.",
      inputSchema: CreateNoteInputSchema,
      outputSchema: CreateNoteOutputSchema,
      annotations: {
        title: "Create Account Note",
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ account, title, body, category }) => {
      const now = new Date().toISOString();
      const id = generateNoteId();
      const uri = noteResourceUri(id);

      const record: NoteRecord = {
        id,
        account,
        title,
        category,
        body,
        createdAt: now,
        updatedAt: now,
      };

      const metadata: NoteSummary = {
        id,
        account,
        title,
        category,
        updatedAt: now,
      };

      await notesKv.put(noteKey(id), JSON.stringify(record), { metadata });
      onResourcesChanged?.();

      return {
        content: [
          {
            type: "text",
            text: `Created note ${id} (${uri}) for ${account}: "${title}" [${category}].`,
          },
        ],
        structuredContent: { note: record, resourceUri: uri },
      };
    },
  );
}
