import { Client } from "pg";

export interface QueryExecutor {
  query<Row extends object = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<Row[]>;
}

const PLACEHOLDER_MARKER = "postgresql://USER:PASSWORD@HOST/";

export class DatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseConfigurationError";
  }
}

/**
 * Validates that `DATABASE_URL` is present and no longer the `.dev.vars.example` placeholder.
 */
export function requireDatabaseUrl(rawUrl: string | undefined): string {
  const trimmed = rawUrl?.trim();
  if (!trimmed || trimmed.startsWith(PLACEHOLDER_MARKER)) {
    throw new DatabaseConfigurationError(
      "Neon DATABASE_URL is not configured. Set DATABASE_URL in .dev.vars (local) or with `wrangler secret put DATABASE_URL` (deployed), then run `npm run db:migrate`.",
    );
  }
  return trimmed;
}

/**
 * Opens one short-lived `pg.Client` per request with an error listener attached,
 * executes `fn`, and always closes the socket before returning.
 */
export async function withPgClient<T>(
  databaseUrl: string | undefined,
  fn: (db: QueryExecutor) => Promise<T>,
): Promise<T> {
  const connectionString = requireDatabaseUrl(databaseUrl);
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });

  // Always attach an error listener so idle/socket errors never crash the Worker isolate.
  let socketError: Error | null = null;
  client.on("error", (err) => {
    socketError = err;
  });

  await client.connect();
  try {
    const executor: QueryExecutor = {
      async query<Row extends object>(
        sql: string,
        params: readonly unknown[] = [],
      ): Promise<Row[]> {
        if (socketError) {
          throw socketError;
        }
        const result = await client.query<Row>(sql, [...params]);
        return result.rows;
      },
    };
    return await fn(executor);
  } finally {
    await client.end().catch(() => undefined);
  }
}
