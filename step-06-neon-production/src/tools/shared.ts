import { toSafeDatabaseMessage, type QueryExecutor } from "../db/client.js";

export type RunTenantDbFn = <T>(
  fn: (db: QueryExecutor) => Promise<T>,
) => Promise<{ result: T; source: "hyperdrive" | "direct" | "test" }>;

/**
 * Formats safe, recoverable MCP tool errors without leaking connection strings,
 * credentials, or cross-tenant row data.
 */
export function formatToolError(err: unknown) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: toSafeDatabaseMessage(err) }],
  };
}
