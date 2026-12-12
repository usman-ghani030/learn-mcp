import { z } from "zod";
import type { VerifiedCaller } from "../auth/better-auth.js";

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

/**
 * Returns the KV prefix strictly scoped to one company (`orgId`) and owner (`userId`).
 */
export function userNotePrefix(caller: Pick<VerifiedCaller, "orgId" | "userId">): string {
  return `org:${caller.orgId}:user:${caller.userId}:note:`;
}

/**
 * Builds the KV key for one note under the verified caller's company and user ID.
 */
export function scopedNoteKey(
  caller: Pick<VerifiedCaller, "orgId" | "userId">,
  id: string,
): string {
  return `${userNotePrefix(caller)}${id}`;
}

export function noteResourceUri(id: string): string {
  return `note://${id}`;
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
 * Shared helper used by both `list_notes` and `resources/list` so KV listing
 * always scopes to the verified caller's prefix.
 */
export async function listNoteSummaries(
  notesKv: KVNamespace,
  caller: Pick<VerifiedCaller, "orgId" | "userId">,
  options: { category?: NoteCategory; limit?: number; cursor?: string } = {},
): Promise<{
  notes: NoteSummary[];
  listComplete: boolean;
  nextCursor: string | null;
}> {
  const { category, limit = 20, cursor } = options;
  const prefix = userNotePrefix(caller);
  const notes: NoteSummary[] = [];
  let currentCursor = cursor;
  let listComplete = true;
  let nextCursor: string | null = null;
  const maxPages = category ? 5 : 1;

  for (let page = 0; page < maxPages; page++) {
    const listed = await notesKv.list<NoteSummary>({
      prefix,
      limit,
      ...(currentCursor ? { cursor: currentCursor } : {}),
    });

    for (const entry of listed.keys) {
      let summary: NoteSummary | null = null;
      const metaParsed = NoteSummarySchema.safeParse(entry.metadata);

      if (metaParsed.success) {
        summary = metaParsed.data;
      } else {
        const fallbackRecord = parseNoteRecord(await notesKv.get(entry.name));
        if (fallbackRecord) {
          summary = {
            id: fallbackRecord.id,
            account: fallbackRecord.account,
            title: fallbackRecord.title,
            category: fallbackRecord.category,
            updatedAt: fallbackRecord.updatedAt,
          };
        }
      }

      if (!summary) {
        continue;
      }

      if (!category || summary.category === category) {
        notes.push(summary);
      }
    }

    listComplete = listed.list_complete;
    nextCursor = listed.list_complete ? null : listed.cursor;

    if (listed.list_complete || notes.length > 0) {
      break;
    }

    currentCursor = listed.cursor;
  }

  return { notes, listComplete, nextCursor };
}

/**
 * Returns a recoverable MCP tool error when a requested note ID does not exist
 * for the caller (whether missing or owned by someone else).
 */
export function formatMissingNoteError(id: string) {
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: `No note found with ID "${id}". Note IDs are case-sensitive and start with "note_". Call list_notes to view your available notes.`,
      },
    ],
  };
}
