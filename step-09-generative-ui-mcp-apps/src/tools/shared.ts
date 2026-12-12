import type { QueryExecutor } from "../db/client.js";
import { toSafeDatabaseMessage } from "../db/client.js";

export type RunTenantDbFn = <T>(
  fn: (db: QueryExecutor) => Promise<T>,
) => Promise<{ result: T; source: string }>;

/**
 * Formats recoverable tool errors without leaking connection strings, credentials,
 * stack traces, or cross-tenant records.
 */
export function formatToolError(err: unknown) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: toSafeDatabaseMessage(err) }],
  };
}
