/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import mig001 from "../db/migrations/001_staging_flat_sales.sql?raw";
import mig002 from "../db/migrations/002_1nf.sql?raw";
import mig003 from "../db/migrations/003_2nf.sql?raw";
import mig004 from "../db/migrations/004_3nf.sql?raw";
import {
  DatabaseConfigurationError,
  requireDatabaseUrl,
  withPgClient,
  type QueryExecutor,
} from "../src/db/client.js";
import {
  BUSINESS_QUESTIONS,
  BUSINESS_QUESTION_SPECS,
  compareDesigns,
  DESCRIBE_COLUMNS_SQL,
  DESCRIBE_CONSTRAINTS_SQL,
  describeSchema,
  runBusinessQuestion,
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
      annotations?: { readOnlyHint?: boolean };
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

async function callAuthedMcp(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
): Promise<{ status: number; payload: JsonRpcResponse }> {
  return callMcpWithFetcher(
    (req) => exports.default.fetch(req),
    token,
    method,
    params,
    id,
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
        client_name: "Vitest Step 5 Client",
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
  authUrl.searchParams.set("scope", "openid profile email sales:read");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", RESOURCE_URL);
  authUrl.searchParams.set("state", "step5-state");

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

/**
 * Wraps `createApp({ runDb })` so authenticated JSON-RPC calls can verify end-to-end
 * token claims, D1 membership lookup, Zod input checks, and fixed SQL `$1 = caller.orgId`.
 */
function createAppWithDbSpy(executor: QueryExecutor): {
  call: (
    token: string,
    method: string,
    params?: Record<string, unknown>,
    id?: number | string,
  ) => Promise<{ status: number; payload: JsonRpcResponse }>;
  recordedCalls: Array<{ sql: string; params: readonly unknown[] }>;
} {
  const recordedCalls: Array<{ sql: string; params: readonly unknown[] }> = [];
  const wrappedExecutor: QueryExecutor = {
    async query<Row extends object = Record<string, unknown>>(
      sql: string,
      params: readonly unknown[] = [],
    ): Promise<Row[]> {
      recordedCalls.push({ sql, params });
      return executor.query<Row>(sql, params);
    },
  };

  const app = createApp({
    runDb: async (fn) => fn(wrappedExecutor),
  });

  return {
    recordedCalls,
    call: (token, method, params = {}, id = 1) =>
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
const hasLiveDatabaseUrl =
  typeof rawDbUrl === "string" &&
  rawDbUrl.trim().length > 0 &&
  !rawDbUrl.startsWith("postgresql://USER:PASSWORD@HOST/");

describe("learn-mcp-step-05 OAuth, relational schema, and read-only tools", () => {
  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  it("serves /health, enforces 401 on /mcp, and advertises sales:read discovery metadata", async () => {
    const health = await exports.default.fetch(`${BASE_URL}/health`, {
      headers: { Host: "localhost:8787" },
    });
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({
      ok: true,
      server: "learn-mcp-step-05",
      mcpEndpoint: "/mcp",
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
    expect(asMeta.status).toBe(200);
    const metaJson = (await asMeta.json()) as {
      scopes_supported?: string[];
    };
    expect(metaJson.scopes_supported).toContain("sales:read");
  });

  it("exposes exactly 3 read-only sales tools after removing KV notes tools", async () => {
    const alice = await signUpAndGetMcpToken({
      name: "Alice Trader",
      email: "alice-step5@stockroom.example",
      password: "Password123!",
    });

    const listRes = await callAuthedMcp(alice.accessToken, "tools/list");
    expect(listRes.status).toBe(200);
    const toolNames = (listRes.payload.result?.tools ?? [])
      .map((t) => t.name)
      .sort();
    expect(toolNames).toEqual([
      "answer_business_question",
      "compare_designs",
      "describe_schema",
    ]);

    for (const tool of listRes.payload.result?.tools ?? []) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
    }

    // Calling a DB tool when DATABASE_URL is still the placeholder yields a clean isError message
    const callRes = await callAuthedMcp(
      alice.accessToken,
      "tools/call",
      {
        name: "describe_schema",
        arguments: { includeStaging: false },
      },
      2,
    );
    expect(callRes.status).toBe(200);
    expect(callRes.payload.result?.isError).toBe(true);
    expect(callRes.payload.result?.content?.[0]?.text).toContain(
      "Neon DATABASE_URL is not configured",
    );

    // Revoking D1 membership blocks subsequent /mcp calls with 403
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?1`)
      .bind(alice.userId)
      .run();
    const revokedRes = await callAuthedMcp(
      alice.accessToken,
      "tools/list",
      {},
      3,
    );
    expect(revokedRes.status).toBe(403);
  });

  it("validates DATABASE_URL helper against missing or placeholder values", () => {
    expect(() => requireDatabaseUrl(undefined)).toThrow(
      DatabaseConfigurationError,
    );
    expect(() =>
      requireDatabaseUrl("postgresql://USER:PASSWORD@HOST/neondb?sslmode=require"),
    ).toThrow(DatabaseConfigurationError);
    expect(
      requireDatabaseUrl("postgresql://realuser:realpass@ep-demo.neon.tech/neondb"),
    ).toBe("postgresql://realuser:realpass@ep-demo.neon.tech/neondb");
  });

  it("verifies numbered SQL migrations enforce 1NF/2NF/3NF, tenant keys, and intentional price history", () => {
    expect(mig001).toContain("CREATE TABLE IF NOT EXISTS staging.flat_sales");
    expect(mig001).toContain("prod_02:Cooking Oil 5L");
    expect(mig001).toContain("'Karachi Foods'");
    expect(mig001).toContain("'Karachi'");
    expect(mig001).toContain("'Lahore'");

    expect(mig002).toContain("CREATE TABLE IF NOT EXISTS staging.sales_1nf");
    expect(mig002).toContain("PRIMARY KEY (org_id, order_id, line_number)");

    expect(mig003).toContain("CREATE TABLE IF NOT EXISTS staging.orders_2nf");
    expect(mig003).toContain("CREATE TABLE IF NOT EXISTS staging.order_lines_2nf");

    // 3NF tables carry org_id in every primary key and composite foreign key
    expect(mig004).toContain("PRIMARY KEY (org_id, category_id)");
    expect(mig004).toContain("PRIMARY KEY (org_id, customer_id)");
    expect(mig004).toContain("PRIMARY KEY (org_id, product_id)");
    expect(mig004).toContain("PRIMARY KEY (org_id, order_id)");
    expect(mig004).toContain("PRIMARY KEY (org_id, order_id, line_number)");
    expect(mig004).toContain("FOREIGN KEY (org_id, customer_id)");
    expect(mig004).toContain("FOREIGN KEY (org_id, category_id)");
    expect(mig004).toContain("unit_price_cents INTEGER NOT NULL");
    expect(mig004).toContain("UNIQUE (org_id, email)");
  });

  it("scopes every fixed business question to caller org_id = $1 and rejects raw SQL", async () => {
    expect(BUSINESS_QUESTIONS).toHaveLength(10);

    for (const q of BUSINESS_QUESTIONS) {
      const spec = BUSINESS_QUESTION_SPECS[q];
      expect(spec.sql).toContain("org_id = $1");
      const params = spec.buildParams("org_alpha", { limit: 10 });
      expect(params[0]).toBe("org_alpha");
    }

    const bob = await signUpAndGetMcpToken({
      name: "Bob Seller",
      email: "bob-step5@stockroom.example",
      password: "Password123!",
    });

    const { call, recordedCalls } = createAppWithDbSpy({
      async query<Row extends object>() {
        return [{ revenue_cents: "18500", order_count: 2 }] as unknown as Row[];
      },
    });

    const okResult = await call(
      bob.accessToken,
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "monthly_revenue", limit: 5 },
      },
      10,
    );
    expect(okResult.status).toBe(200);
    expect(okResult.payload.result?.isError).not.toBe(true);
    expect(recordedCalls).toHaveLength(1);
    expect(recordedCalls[0].params).toEqual([bob.orgId, 5]);
    expect(
      (
        okResult.payload.result?.structuredContent as {
          rows: Array<{ revenue_cents: unknown }>;
        }
      ).rows[0].revenue_cents,
    ).toBe(18500);

    // Passing SQL instead of an enum value fails Zod schema validation before executing anything
    const badResult = await call(
      bob.accessToken,
      "tools/call",
      {
        name: "answer_business_question",
        arguments: { question: "SELECT * FROM pg_tables" },
      },
      11,
    );
    expect(badResult.payload.error || badResult.payload.result?.isError).toBeTruthy();
    expect(recordedCalls).toHaveLength(1);
  });

  it("verifies describe_schema and compare_designs bind org_id = $1 strictly", async () => {
    const carol = await signUpAndGetMcpToken({
      name: "Carol Admin",
      email: "carol-step5@stockroom.example",
      password: "Password123!",
    });

    const { call, recordedCalls } = createAppWithDbSpy({
      async query<Row extends object>(sql: string) {
        if (sql === DESCRIBE_COLUMNS_SQL || sql === DESCRIBE_CONSTRAINTS_SQL) {
          return [] as Row[];
        }
        if (sql.includes("flat_sales_rows")) {
          return [
            {
              flat_sales_rows: 17,
              categories: 4,
              customers: 6,
              products: 8,
              orders: 13,
              order_items: 18,
            },
          ] as unknown as Row[];
        }
        return [] as Row[];
      },
    });

    const schemaRes = await call(
      carol.accessToken,
      "tools/call",
      {
        name: "describe_schema",
        arguments: { includeStaging: true },
      },
      12,
    );
    expect(schemaRes.status).toBe(200);
    expect(schemaRes.payload.result?.isError).not.toBe(true);
    expect(recordedCalls[0].params).toEqual([["public", "staging"]]);

    const cmp = await call(
      carol.accessToken,
      "tools/call",
      {
        name: "compare_designs",
        arguments: { focus: "anomalies" },
      },
      13,
    );
    expect(cmp.status).toBe(200);
    expect(cmp.payload.result?.isError).not.toBe(true);
    for (const qCall of recordedCalls.slice(2)) {
      expect(qCall.params).toEqual([carol.orgId]);
    }
  });

  describe.skipIf(!hasLiveDatabaseUrl)(
    "live PostgreSQL / Neon integration checks",
    () => {
      it("runs describeSchema, all 10 business questions, compareDesigns, and tenant isolation against Postgres", async () => {
        await withPgClient(rawDbUrl, async (db) => {
          const schema = await describeSchema(db, true);
          expect(schema.tables.some((t) => t.tableName === "orders")).toBe(true);
          expect(schema.tables.some((t) => t.tableName === "flat_sales")).toBe(
            true,
          );

          for (const question of BUSINESS_QUESTIONS) {
            const res = await runBusinessQuestion(db, "org_demo", question, {
              limit: 20,
            });
            expect(res.rowCount).toBeGreaterThanOrEqual(0);
          }

          const diff = await compareDesigns(db, "org_demo", "all");
          expect(diff.updateAnomalyEvidence.length).toBeGreaterThan(0);

          const otherTenant = await runBusinessQuestion(
            db,
            "org_does_not_exist",
            "revenue_by_customer",
            { limit: 10 },
          );
          expect(otherTenant.rowCount).toBe(0);
        });
      });
    },
  );
});
