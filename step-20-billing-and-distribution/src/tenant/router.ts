import { Client } from "pg";
import type { QueryExecutor } from "../db/client.js";
import { withSpan } from "../observability/telemetry.js";
import type { TenantContext } from "./context.js";

export type TenantRouterRunner = <T>(
  ctx: TenantContext,
  fn: (db: QueryExecutor) => Promise<T>,
) => Promise<{ result: T; source: string }>;

export interface TenantDbEnv {
  HYPERDRIVE_SHARED?: { connectionString: string };
  HYPERDRIVE?: { connectionString: string };
  HYPERDRIVE_ENTERPRISE?: { connectionString: string };
  DATABASE_URL?: string;
  ENTERPRISE_DATABASE_URL?: string;
  [binding: string]: unknown;
}

const PLACEHOLDER_MARKER = "postgresql://USER:PASSWORD@HOST/";

export class TenantDatabaseConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantDatabaseConfigurationError";
  }
}

export interface RoutedConnection {
  connectionString: string;
  routeLabel: string;
}

/**
 * Turns a verified `TenantContext` (`tier` + `databaseBinding`) into the exact
 * database connection string. Enterprise tenants never fall back to the shared
 * database if their dedicated binding or connection string is missing.
 */
export function resolveTenantDatabaseConnection(
  env: TenantDbEnv,
  ctx: Pick<TenantContext, "tier" | "databaseBinding">,
): RoutedConnection {
  if (ctx.tier === "enterprise") {
    const customBinding = env[ctx.databaseBinding] as
      | { connectionString?: string }
      | string
      | undefined;
    if (
      customBinding &&
      typeof customBinding === "object" &&
      customBinding.connectionString?.trim()
    ) {
      return {
        connectionString: customBinding.connectionString.trim(),
        routeLabel: `enterprise:${ctx.databaseBinding}`,
      };
    }

    const hdEnterprise = env.HYPERDRIVE_ENTERPRISE?.connectionString?.trim();
    if (hdEnterprise) {
      return {
        connectionString: hdEnterprise,
        routeLabel: "enterprise:HYPERDRIVE_ENTERPRISE",
      };
    }

    const directEnterprise = env.ENTERPRISE_DATABASE_URL?.trim();
    if (directEnterprise && !directEnterprise.startsWith(PLACEHOLDER_MARKER)) {
      return {
        connectionString: directEnterprise,
        routeLabel: "enterprise:direct",
      };
    }

    throw new TenantDatabaseConfigurationError(
      `Enterprise tenant database binding (${ctx.databaseBinding}) is not configured. Refuse fallback to shared pool.`,
    );
  }

  const hdShared =
    env.HYPERDRIVE_SHARED?.connectionString?.trim() ||
    env.HYPERDRIVE?.connectionString?.trim();
  if (hdShared) {
    return {
      connectionString: hdShared,
      routeLabel: "shared:HYPERDRIVE_SHARED",
    };
  }

  const directShared = env.DATABASE_URL?.trim();
  if (directShared && !directShared.startsWith(PLACEHOLDER_MARKER)) {
    return {
      connectionString: directShared,
      routeLabel: "shared:direct",
    };
  }

  throw new TenantDatabaseConfigurationError(
    "Shared database connection is not configured. Bind HYPERDRIVE_SHARED or set DATABASE_URL in .dev.vars / secrets.",
  );
}

/**
 * Opens one request-scoped Postgres connection via the tenant router, starts a
 * transaction, sets `set_config('app.tenant_id', $1, true)` from the verified
 * `TenantContext`, runs `fn`, and commits (or rolls back on error).
 */
export async function routeForTenant<T>(
  ctx: TenantContext,
  env: TenantDbEnv,
  fn: (db: QueryExecutor) => Promise<T>,
  customRunner?: TenantRouterRunner,
): Promise<{ result: T; source: string }> {
  return withSpan(
    "db.tenant_tx",
    "db",
    {
      orgId: ctx.orgId,
      userId: ctx.userId,
      traceId: ctx.requestId,
      attributes: {
        tier: ctx.tier,
        mode: customRunner ? "custom_runner" : "postgres",
      },
    },
    async () => {
      if (customRunner) {
        return customRunner(ctx, fn);
      }

      const { connectionString, routeLabel } = resolveTenantDatabaseConnection(
        env,
        ctx,
      );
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
        return { result, source: routeLabel };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        await client.end().catch(() => undefined);
      }
    },
  );
}

/**
 * Narrow webhook-only helper that maps a verified Stripe Checkout session ID or
 * subscription ID to its stored `(org_id, plan_id)` before any tenant write.
 * Never trusts Stripe event metadata (`metadata.orgId`).
 */
export async function resolveWebhookCompanyTarget(
  env: TenantDbEnv,
  sessionId?: string | null,
  subscriptionId?: string | null,
  customLookup?: (
    sessionId?: string | null,
    subscriptionId?: string | null,
  ) => Promise<{ orgId: string; planId: string } | null>,
): Promise<{ orgId: string; planId: string } | null> {
  if (customLookup) {
    return customLookup(sessionId, subscriptionId);
  }
  const { connectionString } = resolveTenantDatabaseConnection(env, {
    tier: "shared",
    databaseBinding: "HYPERDRIVE_SHARED",
  });
  const client = new Client({
    connectionString,
    connectionTimeoutMillis: 10_000,
    query_timeout: 15_000,
  });
  await client.connect();
  try {
    const res = await client.query<{ org_id: string; plan_id: string }>(
      `SELECT org_id, plan_id FROM public.resolve_stripe_webhook_target($1, $2)`,
      [sessionId ?? null, subscriptionId ?? null],
    );
    const row = res.rows[0];
    return row ? { orgId: row.org_id, planId: row.plan_id } : null;
  } finally {
    await client.end().catch(() => undefined);
  }
}
