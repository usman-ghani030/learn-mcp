import { redactSecrets } from "../security/secrets.js";
import { ForbiddenError } from "../tenant/context.js";
import { TenantDatabaseConfigurationError } from "../tenant/router.js";

export interface QueryExecutor {
  query<Row extends object = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<Row[]>;
}

export class DomainValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainValidationError";
  }
}

export class RateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RateLimitError";
  }
}

/**
 * Formats tool errors cleanly without exposing connection strings, credentials,
 * stack traces, or cross-tenant row details.
 */
export function toSafeDatabaseMessage(err: unknown): string {
  if (
    err instanceof TenantDatabaseConfigurationError ||
    err instanceof DomainValidationError ||
    err instanceof ForbiddenError ||
    err instanceof RateLimitError
  ) {
    return redactSecrets(err.message);
  }
  if (err instanceof Error) {
    const code = (err as Error & { code?: string }).code;
    if (code === "42501") {
      return "Database permission denied for this operation.";
    }
    if (code === "23505") {
      return "Conflict: duplicate identifier. Please retry.";
    }
    if (code === "23503" || code === "23514") {
      return "Validation failed: referenced record not found or constraint check failed.";
    }
    if (code === "28P01" || code === "ECONNREFUSED" || code === "ETIMEDOUT") {
      return "Unable to reach the tenant database right now.";
    }
    return `Database operation failed (${code ?? "error"}).`;
  }
  return "Database operation failed due to an unexpected error.";
}
