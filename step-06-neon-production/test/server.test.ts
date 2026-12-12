/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import mig005 from "../db/migrations/005_least_privilege_role.sql?raw";
import mig006 from "../db/migrations/006_rls.sql?raw";
import {
  DatabaseConfigurationError,
  DomainValidationError,
  forTenant,
  resolveConnectionString,
  toSafeDatabaseMessage,
  type QueryExecutor,
} from "../src/db/client.js";
import {
  AUDITABLE_BUSINESS_QUERIES,
  BUSINESS_QUESTIONS,
  createOrder,
  decodeOrderCursor,
  encodeOrderCursor,
  getSalesSummary,
  listOrders,
} from "../src/db/queries.js";
import { createApp } from "../src/index.js";

const BASE_URL = "http://localhost:8787";
const RESOURCE_URL = `${BASE_URL}/mcp`;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: {
    tools?: Array<{
      name: string;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
      };
    }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: {
    code: number;
    message: string;
  };
}

/**
 * Audits a SQL statement touching Stockroom business tables to ensure it includes
 * an explicit `org_id` predicate/column bound to `$1`. Catches missing `WHERE org_id`
 * bugs even when PostgreSQL RLS alone would mask them.
 */
export function auditTenantQuerySql(name: string, sql: string): void {
  const normalized = sql.replace(/\s+/g, " ").trim();
  const isInsert = /^INSERT\s+INTO/i.test(normalized);
  if (isInsert) {
    if (!/\borg_id\b/i.test(normalized) || !normalized.includes("$1")) {
      throw new Error(
        `Query "${name}" inserts into a tenant table without explicit org_id = $1.`,
      );
    }
    return;
  }

  if (!/\borg_id\s*=\s*\$1\b/i.test(normalized)) {
    throw new Error(
      `Query "${name}" is missing an explicit \`org_id = $1\` predicate.`,
    );
  }
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function createPkcePair(): Promise<{ verifier: string; challenge: string }> {
  const random = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64UrlEncode(random);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = base64UrlEncode(new Uint8Array(digest));
  return { verifier, challenge };
}

function extractCookies(response: Response): string {
  const setCookie = response.headers.getSetCookie?.() ?? [];
  if (setCookie.length > 0) {
    return setCookie.map((cookie) => cookie.split(";")[0]).join("; ");
  }
  const single = response.headers.get("set-cookie");
  return single ? single.split(";")[0] : "";
}

async function callMcpWithFetcher(
  fetcher: (request: Request) => Promise<Response>,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
): Promise<{ status: number; payload: JsonRpcResponse }> {
  const response = await fetcher(
    new Request(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params,
      }),
    }),
  );

  const contentType = response.headers.get("content-type") ?? "";
  const rawBody = await response.text();

  if (contentType.includes("application/json")) {
    return {
      status: response.status,
      payload: JSON.parse(rawBody) as JsonRpcResponse,
    };
  }

  const dataLines = rawBody
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line.length > 0);

  for (const line of dataLines) {
    const parsed = JSON.parse(line) as JsonRpcResponse;
    if (parsed.id === id) {
      return { status: response.status, payload: parsed };
    }
  }

  throw new Error(
    `Could not parse MCP response (${response.status} ${contentType}): ${rawBody}`,
  );
}

async function signUpAndGetMcpToken(input: {
  name: string;
  email: string;
  password: string;
}): Promise<{
  userId: string;
  orgId: string;
  accessToken: string;
}> {
  const signUpRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/sign-up/email`,
    {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Origin: BASE_URL,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    },
  );
  expect(signUpRes.status, await signUpRes.clone().text()).toBe(200);
  const cookie = extractCookies(signUpRes);
  const signUpBody = (await signUpRes.json()) as {
    user: { id: string };
  };
  const userId = signUpBody.user.id;

  const membership = await env.AUTH_DB.prepare(
    `SELECT organizationId FROM member WHERE userId = ?1 LIMIT 1`,
  )
    .bind(userId)
    .first<{ organizationId: string }>();
  expect(membership?.organizationId).toBeTruthy();
  const orgId = membership!.organizationId;

  const dcrRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_name: "Vitest Step 6 Client",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    },
  );
  expect(dcrRes.status, await dcrRes.clone().text()).toBe(201);
  const client = (await dcrRes.json()) as { client_id: string };

  const { verifier, challenge } = await createPkcePair();
  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set(
    "redirect_uri",
    "https://claude.ai/api/mcp/auth_callback",
  );
  authUrl.searchParams.set(
    "scope",
    "openid profile email sales:read sales:write",
  );
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", RESOURCE_URL);
  authUrl.searchParams.set("state", "step6-state");

  const authRes = await exports.default.fetch(authUrl.toString(), {
    headers: {
      Host: "localhost:8787",
      Cookie: cookie,
    },
    redirect: "manual",
  });
  expect(authRes.status).toBe(302);
  const consentLocation = new URL(authRes.headers.get("location")!, BASE_URL);

  const consentRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/consent`,
    {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Origin: BASE_URL,
        Cookie: cookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentLocation.search.slice(1),
      }),
    },
  );
  expect(consentRes.status, await consentRes.clone().text()).toBe(200);
  const consentData = (await consentRes.json()) as { url: string };
  const code = new URL(consentData.url).searchParams.get("code");
  expect(code).toBeTruthy();

  const tokenRes = await exports.default.fetch(
    `${BASE_URL}/api/auth/oauth2/token`,
    {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client.client_id,
        code: code!,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_verifier: verifier,
        resource: RESOURCE_URL,
      }),
    },
  );
  expect(tokenRes.status, await tokenRes.clone().text()).toBe(200);
  const tokenData = (await tokenRes.json()) as { access_token: string };

  return {
    userId,
    orgId,
    accessToken: tokenData.access_token,
  };
}

function createAppWithTenantSpy(executor: QueryExecutor) {
  const tenantTransitions: string[] = [];
  const recordedCalls: Array<{
    orgId: string;
    sql: string;
    params: readonly unknown[];
  }> = [];

  const app = createApp({
    runTenant: async (orgId, fn) => {
      tenantTransitions.push(orgId);
      const scopedExecutor: QueryExecutor = {
        async query<Row extends object>(
          sql: string,
          params: readonly unknown[] = [],
        ): Promise<Row[]> {
          recordedCalls.push({ orgId, sql, params });
          return executor.query<Row>(sql, params);
        },
      };
      return fn(scopedExecutor);
    },
  });

  return {
    tenantTransitions,
    recordedCalls,
    call: (
      token: string,
      method: string,
      params: Record<string, unknown> = {},
      id: number | string = 1,
    ) =>
      callMcpWithFetcher(
        async (req) =>
          app.fetch!(
            req as Parameters<NonNullable<typeof app.fetch>>[0],
            env,
            {} as ExecutionContext,
          ),
        token,
        method,
        params,
        id,
      ),
  };
}

const rawDbUrl = (env as unknown as { DATABASE_URL?: string }).DATABASE_URL;
const connectorDbUrl = (
  env as unknown as { CONNECTOR_DATABASE_URL?: string }
).CONNECTOR_DATABASE_URL;
const hasLiveDatabaseUrl =
  typeof rawDbUrl === "string" &&
  rawDbUrl.trim().length > 0 &&
  !rawDbUrl.startsWith("postgresql://USER:PASSWORD@HOST/");

describe("learn-mcp-step-06 Hyperdrive, pagination, atomic writes, and forced RLS", () => {
  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  it("serves /health, enforces 401 discovery on /mcp, and advertises sales:read sales:write", async () => {
    const health = await exports.default.fetch(`${BASE_URL}/health`, {
      headers: { Host: "localhost:8787" },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      server: "learn-mcp-step-06",
      mcpEndpoint: "/mcp",
      hyperdriveBound: false,
    });

    const unauth = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("www-authenticate")).toContain(
      "resource_metadata=",
    );

    const asMeta = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-authorization-server`,
      { headers: { Host: "localhost:8787" } },
    );
    const metaJson = (await asMeta.json()) as { scopes_supported?: string[] };
    expect(metaJson.scopes_supported).toContain("sales:read");
    expect(metaJson.scopes_supported).toContain("sales:write");
  });

  it("prefers Hyperdrive connectionString over DATABASE_URL and formats errors without leaking secrets", () => {
    expect(
      resolveConnectionString({
        HYPERDRIVE: { connectionString: "postgres://hd-local/db" },
        DATABASE_URL: "postgresql://secret-user:supersecret@neon.tech/db",
      }),
    ).toEqual({
      connectionString: "postgres://hd-local/db",
      source: "hyperdrive",
    });

    expect(() =>
      resolveConnectionString({
        DATABASE_URL: "postgresql://USER:PASSWORD@HOST/neondb?sslmode=require",
      }),
    ).toThrow(DatabaseConfigurationError);

    const masked = toSafeDatabaseMessage(
      Object.assign(new Error("password authentication failed for secret"), {
        code: "28P01",
      }),
    );
    expect(masked).not.toContain("secret");
  });

  it("verifies migrations 005 & 006 enforce NOBYPASSRLS, REVOKE TRUNCATE, and FORCE RLS with NULLIF", () => {
    expect(mig005).toContain("CREATE ROLE mcp_connector");
    expect(mig005).toContain("NOBYPASSRLS");
    expect(mig005).toContain("REVOKE TRUNCATE ON public.categories");
    expect(mig005).toContain("FROM PUBLIC, mcp_connector, CURRENT_USER");

    for (const table of [
      "public.categories",
      "public.customers",
      "public.products",
      "public.orders",
      "public.order_items",
    ]) {
      expect(mig006).toContain(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);
      expect(mig006).toContain(`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`);
    }
    expect(mig006).toContain(
      "USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))",
    );
    expect(mig006).toContain(
      "WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''))",
    );
  });

  it("query audit catches any SQL missing explicit org_id = $1 (planted bug #3)", () => {
    expect(AUDITABLE_BUSINESS_QUERIES.length).toBeGreaterThanOrEqual(
      BUSINESS_QUESTIONS.length + 7,
    );

    for (const q of AUDITABLE_BUSINESS_QUERIES) {
      auditTenantQuerySql(q.name, q.sql);
    }

    // Planted Bug #3 simulation: a query omitting `WHERE org_id = $1`
    expect(() =>
      auditTenantQuerySql(
        "planted_missing_org_id",
        "SELECT * FROM public.orders WHERE status = $1",
      ),
    ).toThrow(/missing an explicit `org_id = \$1` predicate/i);
  });

  it("registers the 5 production tools with accurate annotations and scopes all calls via forTenant", async () => {
    const alice = await signUpAndGetMcpToken({
      name: "Alice Ops",
      email: "alice-step6@stockroom.example",
      password: "Password123!",
    });

    const { call, tenantTransitions, recordedCalls } = createAppWithTenantSpy({
      async query<Row extends object>(sql: string) {
        if (sql.includes("FROM public.orders o") && sql.includes("LIMIT $9")) {
          return [
            {
              orderId: "ord_1012",
              orderDate: "2026-11-26",
              status: "pending",
              customerId: "cust_04",
              customerName: "Faisalabad Wholesale",
              lineCount: 1,
              totalUnits: 15,
              totalCents: "72000",
            },
            {
              orderId: "ord_1011",
              orderDate: "2026-11-09",
              status: "confirmed",
              customerId: "cust_01",
              customerName: "Karachi Foods",
              lineCount: 1,
              totalUnits: 20,
              totalCents: "44000",
            },
          ] as unknown as Row[];
        }
        return [] as Row[];
      },
    });

    const listed = await call(alice.accessToken, "tools/list");
    expect(listed.status).toBe(200);
    const tools = listed.payload.result?.tools ?? [];
    expect(tools.map((t) => t.name).sort()).toEqual([
      "answer_business_question",
      "create_order",
      "describe_schema",
      "get_sales_summary",
      "list_orders",
    ]);

    const annotationsByName = Object.fromEntries(
      tools.map((t) => [t.name, t.annotations]),
    );
    expect(annotationsByName.list_orders?.readOnlyHint).toBe(true);
    expect(annotationsByName.get_sales_summary?.readOnlyHint).toBe(true);
    expect(annotationsByName.describe_schema?.readOnlyHint).toBe(true);
    expect(annotationsByName.answer_business_question?.readOnlyHint).toBe(true);
    expect(annotationsByName.create_order?.readOnlyHint).toBe(false);

    // Cursor pagination fetches limit + 1 and returns nextCursor when hasMore is true
    const page1 = await call(
      alice.accessToken,
      "tools/call",
      { name: "list_orders", arguments: { limit: 1 } },
      2,
    );
    expect(page1.status).toBe(200);
    const sc = page1.payload.result?.structuredContent as {
      orders: Array<{ orderId: string; totalCents: number }>;
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(sc.orders).toHaveLength(1);
    expect(sc.orders[0].orderId).toBe("ord_1012");
    expect(sc.orders[0].totalCents).toBe(72000);
    expect(sc.hasMore).toBe(true);
    expect(sc.nextCursor).toBe(encodeOrderCursor("2026-11-26", "ord_1012"));
    expect(decodeOrderCursor(sc.nextCursor!)).toEqual({
      orderDate: "2026-11-26",
      orderId: "ord_1012",
    });

    expect(tenantTransitions).toEqual([alice.orgId]);
    expect(recordedCalls[0].params[0]).toBe(alice.orgId);
  });

  it("enforces atomic create_order pricing, identical cross-tenant not-found messages, and invalid cursor handling", async () => {
    const bob = await signUpAndGetMcpToken({
      name: "Bob Manager",
      email: "bob-step6@stockroom.example",
      password: "Password123!",
    });

    const { call } = createAppWithTenantSpy({
      async query<Row extends object>(sql: string, params: readonly unknown[] = []) {
        if (sql.includes("FROM public.customers")) {
          const customerId = params[1];
          if (customerId === "cust_01") {
            return [{ customerId: "cust_01", name: "Karachi Foods" }] as Row[];
          }
          return [] as Row[];
        }
        if (sql.includes("FROM public.products")) {
          return [
            {
              productId: "prod_01",
              name: "Basmati Rice 25kg",
              catalogPriceCents: 4800,
              active: true,
            },
          ] as Row[];
        }
        return [] as Row[];
      },
    });

    const created = await call(
      bob.accessToken,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_01",
          orderDate: "2026-12-09",
          items: [{ productId: "prod_01", quantity: 3 }],
        },
      },
      20,
    );
    expect(created.payload.result?.isError).not.toBe(true);
    const createdSc = created.payload.result?.structuredContent as {
      totalUnits: number;
      totalCents: number;
      items: Array<{ unitPriceCents: number; lineTotalCents: number }>;
    };
    expect(createdSc.totalUnits).toBe(3);
    expect(createdSc.totalCents).toBe(14400);
    expect(createdSc.items[0].unitPriceCents).toBe(4800);

    // Identical "Customer not found." error whether non-existent or another org's ID
    const missingCustomer = await call(
      bob.accessToken,
      "tools/call",
      {
        name: "create_order",
        arguments: {
          customerId: "cust_other_company",
          items: [{ productId: "prod_01", quantity: 1 }],
        },
      },
      21,
    );
    expect(missingCustomer.payload.result?.isError).toBe(true);
    expect(missingCustomer.payload.result?.content?.[0]?.text).toBe(
      "Customer not found.",
    );

    // Invalid cursor returns clean recoverable validation error
    await expect(
      listOrders(
        {
          async query() {
            return [];
          },
        },
        bob.orgId,
        { limit: 10, cursor: "not-valid-base64!" },
      ),
    ).rejects.toThrow(DomainValidationError);

    // Summary helper returns normalized totals
    const summary = await getSalesSummary(
      {
        async query<Row extends object>(sql: string) {
          if (sql.includes("GROUP BY")) {
            return [
              {
                group_key: "2026-11",
                label: "2026-11",
                order_count: 2,
                total_units: 35,
                revenue_cents: "116000",
              },
            ] as unknown as Row[];
          }
          return [
            { orderCount: 2, totalUnits: 35, revenueCents: "116000" },
          ] as unknown as Row[];
        },
      },
      bob.orgId,
      { groupBy: "month", limit: 12 },
    );
    expect(summary.totals.revenueCents).toBe(116000);
    expect(summary.buckets[0].revenue_cents).toBe(116000);
  });

  describe.skipIf(!hasLiveDatabaseUrl)(
    "live PostgreSQL / Neon Data Matrix & least-privilege verification",
    () => {
      it("verifies mcp_connector NOBYPASSRLS, privilege hardening, and cross-tenant Data Matrix isolation across all 5 tables", async () => {
        const runtimeUrl = connectorDbUrl ?? rawDbUrl;

        // 1. Check role & privilege hardening via forTenant
        await forTenant(
          { env: { DATABASE_URL: runtimeUrl }, orgId: "org_demo" },
          async (db) => {
            const roleRows = await db.query<{
              rolbypassrls: boolean;
              rolsuper: boolean;
            }>(
              `SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'mcp_connector'`,
            );
            expect(roleRows[0]).toEqual({
              rolbypassrls: false,
              rolsuper: false,
            });

            // Verify zero SECURITY DEFINER functions or non-invoker views in public
            const secDef = await db.query<{ proname: string }>(
              `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = 'public' AND p.prosecdef = true`,
            );
            expect(secDef).toHaveLength(0);

            const unsafeViews = await db.query<{ viewname: string }>(
              `SELECT viewname FROM pg_views WHERE schemaname = 'public'`,
            );
            expect(unsafeViews).toHaveLength(0);
          },
        );

        // 2. Data Matrix: acting as org_attacker against every table must return 0 org_demo rows
        await forTenant(
          { env: { DATABASE_URL: runtimeUrl }, orgId: "org_attacker" },
          async (db) => {
            for (const table of [
              "categories",
              "customers",
              "products",
              "orders",
              "order_items",
            ]) {
              const rows = await db.query<{ cnt: number }>(
                `SELECT COUNT(*)::int AS cnt FROM public.${table}`,
              );
              expect(rows[0].cnt).toBe(0);
            }

            // Cross-tenant INSERT attempt must be rejected by RLS WITH CHECK (42501)
            await expect(
              db.query(
                `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
                 VALUES ('org_demo', 'ord_hijack', 'cust_01', '2026-12-09', 'confirmed')`,
              ),
            ).rejects.toThrow();

            // Tool attempt referencing org_demo IDs returns identical not-found
            await expect(
              createOrder(db, "org_attacker", {
                customerId: "cust_01",
                items: [{ productId: "prod_01", quantity: 1 }],
              }),
            ).rejects.toThrow("Customer not found.");
          },
        );
      });
    },
  );
});
