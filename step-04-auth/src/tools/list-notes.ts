import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { VerifiedCaller } from "../auth/better-auth.js";
import {
  listNoteSummaries,
  NoteCategorySchema,
  NoteSummarySchema,
} from "../notes/types.js";

const ListNotesInputSchema = z.object({
  category: NoteCategorySchema.optional().describe(
    "Optional category filter ('call', 'order', 'follow_up', or 'general'). Omit to list all of your notes.",
  ),
  limit: z
    .number()
    .int()
    .min(1, "Limit must be at least 1.")
    .max(50, "Limit must be 50 or fewer.")
    .default(20)
    .describe("Maximum number of note summaries to return per page (1 to 50, default 20)."),
  cursor: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .optional()
    .describe("Opaque pagination cursor from a previous list_notes response."),
});

const ListNotesOutputSchema = z.object({
  notes: z.array(NoteSummarySchema).describe("Page of matching note summaries."),
  returnedCount: z.number().int().describe("Number of notes returned in this page."),
  listComplete: z
    .boolean()
    .describe("True when there are no more pages left to fetch."),
  nextCursor: z
    .string()
    .nullable()
    .describe("Cursor to pass to list_notes for the next page, or null if complete."),
});

/**
 * Lists only notes belonging to the verified caller (`orgId` + `userId`).
 */
export function registerListNotesTool(
  server: McpServer,
  notesKv: KVNamespace,
  caller: VerifiedCaller,
): void {
  server.registerTool(
    "list_notes",
    {
      title: "List Account Notes",
      description:
        "List your saved Stockroom customer account notes as short summaries (ID, account, title, category, updatedAt) with cursor pagination. Only lists notes owned by the signed-in user in their current company. Use get_note to read a note's full body.",
      inputSchema: ListNotesInputSchema,
      outputSchema: ListNotesOutputSchema,
      annotations: {
        title: "List Account Notes",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ category, limit, cursor }) => {
      const { notes, listComplete, nextCursor } = await listNoteSummaries(
        notesKv,
        caller,
        {
          ...(category !== undefined ? { category } : {}),
          limit,
          ...(cursor !== undefined ? { cursor } : {}),
        },
      );

      const output = {
        notes,
        returnedCount: notes.length,
        listComplete,
        nextCursor,
      };

      const summaryLines =
        notes.length === 0
          ? "No account notes found."
          : notes
              .map(
                (note) =>
                  `- ${note.id} | ${note.account} | ${note.title} [${note.category}]`,
              )
              .join("\n");

      const footer = listComplete
        ? ""
        : `\nMore notes available. Pass cursor="${nextCursor}" to fetch the next page.`;

      return {
        content: [
          {
            type: "text",
            text: `Found ${notes.length} note(s) for ${caller.orgName}:\n${summaryLines}${footer}`,
          },
        ],
        structuredContent: output,
      };
    },
  );
}
