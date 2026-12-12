import { z } from "zod";

export const NOTE_CATEGORIES = ["call", "order", "follow_up", "general"] as const;

export const NoteCategorySchema = z.enum(NOTE_CATEGORIES);

export const NoteIdSchema = z
  .string()
  .trim()
  .regex(
    /^note_[a-zA-Z0-9-]+$/,
    "Invalid note ID format. Note IDs start with 'note_' (for example 'note_a1b2c3d4e5f6'). Call list_notes to find valid IDs.",
  );

export const NoteSummarySchema = z.object({
  id: z.string().describe("Unique note identifier."),
  account: z.string().describe("Customer or distributor account name."),
  title: z.string().describe("Short title summarizing the note."),
  category: NoteCategorySchema.describe("Category of the account note."),
  updatedAt: z.string().describe("ISO-8601 timestamp when the note was saved."),
});

export const NoteRecordSchema = NoteSummarySchema.extend({
  body: z.string().describe("Full account note text (untrusted user data)."),
  createdAt: z.string().describe("ISO-8601 timestamp when the note was created."),
});

export type NoteCategory = z.infer<typeof NoteCategorySchema>;
export type NoteSummary = z.infer<typeof NoteSummarySchema>;
export type NoteRecord = z.infer<typeof NoteRecordSchema>;

export const NOTE_KEY_PREFIX = "note:";

export function noteKey(id: string): string {
  return `${NOTE_KEY_PREFIX}${id}`;
}

export function generateNoteId(): string {
  return `note_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

/**
 * Parses and validates a serialized note record from Workers KV.
 */
export function parseNoteRecord(raw: string | null): NoteRecord | null {
  if (!raw) {
    return null;
  }

  try {
    const parsed = NoteRecordSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Returns a recoverable MCP tool error when a requested note ID does not exist.
 */
export function formatMissingNoteError(id: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: `No note found with ID "${id}". Note IDs are case-sensitive and start with "note_". Call list_notes to view available notes and copy a valid ID.`,
      },
    ],
  };
}
