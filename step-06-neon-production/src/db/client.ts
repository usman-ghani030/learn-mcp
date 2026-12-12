import { Client } from "pg";

export interface QueryExecutor {
  query<Row extends object = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<Row[]>;
}

export type TenantRunner = <T>(
  orgId: string,
  fn: (db: QueryExecutor) => Promise<T>,
) => Promise<T>;

export interface DatabaseEnv {
  HYPERDRIVE?: { connectionString: string };
  DATABASE_URL?: string;
}

const PLACEHOLDER_MARKER = "postgresql://USER:PASSWORD@HOST/";

export class DatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigurationError";
  }
}

export class DomainValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DomainValidationError";
  }
}

export interface ConnectionResolution {
  connectionString: string;
  source: "hyperdrive" | "direct";
}

/**
 * Resolves the Postgres connection string, preferring Cloudflare Hyperdrive
 * (`env.HYPERDRIVE.connectionString`) and falling back to `DATABASE_URL` when
 * Hyperdrive is not bound yet.
 */
export function resolveConnectionString(env: DatabaseEnv): ConnectionResolution {
  const hdUrl = env.HYPERDRIVE?.connectionString?.trim();
  if (hdUrl) {
    return { connectionString: hdUrl, source: "hyperdrive" };
  }

  const directUrl = env.DATABASE_URL?.trim();
  if (!directUrl || directUrl.startsWith(PLACEHOLDER_MARKER)) {
    throw new DatabaseConfigurationError(
      "Postgres connection is not configured. Bind Cloudflare Hyperdrive (HYPERDRIVE) or set DATABASE_URL in .dev.vars / Wrangler secrets, then run `npm run db:migrate`.",
    );
  }

  return { connectionString: directUrl, source: "direct" };
}

/**
 * Formats database errors without leaking connection strings, credentials, or
 * internal table rows.
 */
export function toSafeDatabaseMessage(err: unknown): string {
  if (err instanceof DatabaseConfigurationError || err instanceof DomainValidationError) {
    return err.message;
  }
  if (err instanceof Error) {
    const code = (err as Error & { code?: string }).code;
    if (code === "42501") {
      return "Database permission denied for this operation.";
    }
    if (code === "23505") {
      return "Order conflict: duplicate identifier. Please retry.";
    }
    if (code === "23503" || code === "23514") {
      return "Validation failed: referenced record not found or constraint check failed.";
    }
    if (code === "28P01" || code === "ECONNREFUSED" || code === "ETIMEDOUT") {
      return "Unable to reach the database right now. Please verify Hyperdrive / Neon settings.";
    }
    return `Database operation failed (${code ?? "error"}).`;
  }
  return "Database operation failed due to an unexpected error.";
}

/**
 * Opens a short-lived `pg.Client` (via Hyperdrive in production), begins one
 * transaction, sets transaction-local `app.tenant_id = $1` (`true`), runs `fn`,
 * commits on success, or rolls back on failure.
 */
export async function forTenant<T>(
  ctx: {
    env: DatabaseEnv;
    orgId: string;
    runTenant?: TenantRunner;
  },
  fn: (db: QueryExecutor) => Promise<T>,
): Promise<{ result: T; source: "hyperdrive" | "direct" | "test" }> {
  if (!ctx.orgId.trim()) {
    throw new DomainValidationError("Missing verified company context.");
  }

  if (ctx.runTenant) {
    const result = await ctx.runTenant(ctx.orgId, fn);
    return { result, source: "test" };
  }

  const { connectionString, source } = resolveConnectionString(ctx.env);
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });

  let socketError: Error | null = null;
  client.on("error", (err) => {
    socketError = err;
  });

  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      ctx.orgId,
    ]);

    const executor: QueryExecutor = {
      async query<Row extends object>(
        sql: string,
        params: readonly unknown[] = [],
      ): Promise<Row[]> {
        if (socketError) {
          throw socketError;
        }
        const res = await client.query<Row>(sql, [...params]);
        return res.rows;
      },
    };

    const result = await fn(executor);
    await client.query("COMMIT");
    return { result, source };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    await client.end().catch(() => undefined);
  }
}
