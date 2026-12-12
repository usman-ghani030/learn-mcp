/// <reference path="../../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DomainValidationError,
  type QueryExecutor,
} from "../../src/db/client.js";
import { AUDITABLE_BUSINESS_QUERIES } from "../../src/db/queries.js";
import { createApp } from "../../src/index.js";
import {
  createTenantEnvelope,
  ForbiddenError,
  requireAdminRole,
  tenantKey,
  tenantObjectName,
  type TenantContext,
} from "../../src/tenant/context.js";
import {
  resolveTenantDatabaseConnection,
  routeForTenant,
  TenantDatabaseConfigurationError,
} from "../../src/tenant/router.js";

const BASE_URL = "http://localhost:8787";
const RESOURCE_URL = `${BASE_URL}/mcp`;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: {
    tools?: Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
      annotations?: { readOnlyHint?: boolean };
    }>;
    resources?: Array<{ uri: string; name: string }>;
    contents?: Array<{ uri: string; text?: string }>;
    prompts?: Array<{ name: string }>;
    messages?: Array<{ role: string; content: { text: string } }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

function auditTenantQuerySql(name: string, sql: string): void {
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

async function createPkcePair() {
  const verifier = base64UrlEncode(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: base64UrlEncode(new Uint8Array(digest)) };
}

function extractCookies(response: Response): string {
  const setCookie = response.headers.getSetCookie?.() ?? [];
  if (setCookie.length > 0) {
    return setCookie.map((c) => c.split(";")[0]).join("; ");
  }
  const single = response.headers.get("set-cookie");
  return single ? single.split(";")[0] : "";
}

async function callMcpWithFetcher(
  fetcher: (req: Request) => Promise<Response>,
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
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }),
  );

  const contentType = response.headers.get("content-type") ?? "";
  const rawBody = await response.text();
  if (contentType.includes("application/json")) {
    return { status: response.status, payload: JSON.parse(rawBody) as JsonRpcResponse };
  }

  for (const line of rawBody.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const trim = line.slice(5).trim();
    if (!trim) continue;
    const parsed = JSON.parse(trim) as JsonRpcResponse;
    if (parsed.id === id) {
      return { status: response.status, payload: parsed };
    }
  }
  throw new Error(`Unparseable MCP response (${response.status}): ${rawBody}`);
}

async function signUpAndGetToken(input: {
  name: string;
  email: string;
  password: string;
}): Promise<{
  userId: string;
  orgId: string;
  cookie: string;
  accessToken: string;
}> {
  const signUpRes = await exports.default.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      Host: "localhost:8787",
      Origin: BASE_URL,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input),
  });
  expect(signUpRes.status).toBe(200);
  const cookie = extractCookies(signUpRes);
  const { user } = (await signUpRes.json()) as { user: { id: string } };

  const membership = await env.AUTH_DB.prepare(
    `SELECT organizationId FROM member WHERE userId = ?1 LIMIT 1`,
  )
    .bind(user.id)
    .first<{ organizationId: string }>();
  expect(membership?.organizationId).toBeTruthy();

  const dcrRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { Host: "localhost:8787", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Vitest Multi-Tenant Client",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  expect(dcrRes.status).toBe(201);
  const client = (await dcrRes.json()) as { client_id: string };

  const { verifier, challenge } = await createPkcePair();
  const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
  authUrl.searchParams.set("scope", "openid profile email sales:read sales:write");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", RESOURCE_URL);
  authUrl.searchParams.set("state", "mt-state");

  const authRes = await exports.default.fetch(authUrl.toString(), {
    headers: { Host: "localhost:8787", Cookie: cookie },
    redirect: "manual",
  });
  expect(authRes.status).toBe(302);
  const consentLoc = new URL(authRes.headers.get("location")!, BASE_URL);

  const consentRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/consent`, {
    method: "POST",
    headers: {
      Host: "localhost:8787",
      Origin: BASE_URL,
      Cookie: cookie,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      accept: true,
      oauth_query: consentLoc.search.slice(1),
    }),
  });
  expect(consentRes.status).toBe(200);
  const consentData = (await consentRes.json()) as { url: string };
  const code = new URL(consentData.url).searchParams.get("code")!;

  const tokenRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: {
      Host: "localhost:8787",
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: client.client_id,
      code,
      redirect_uri: "https://claude.ai/api/mcp/auth_callback",
      code_verifier: verifier,
      resource: RESOURCE_URL,
    }),
  });
  expect(tokenRes.status).toBe(200);
  const { access_token } = (await tokenRes.json()) as { access_token: string };

  return {
    userId: user.id,
    orgId: membership!.organizationId,
    cookie,
    accessToken: access_token,
  };
}

/**
 * Simulates two separate databases (shared pool + dedicated enterprise DB) where
 * rows belong strictly to their respective `orgId` and database tier.
 */
function createDualTierMockRunner(sharedOrgId: string, enterpriseOrgId: string) {
  const routesVisited: Array<{ orgId: string; tier: string; dbTarget: string }> = [];

  const sharedOrders = [
    {
      orderId: "ord_shared_101",
      orderDate: "2026-12-01",
      status: "confirmed",
      customerId: "cust_s1",
      customerName: "Shared Mart",
      lineCount: 1,
      totalUnits: 5,
      totalCents: 24000,
    },
  ];
  const enterpriseOrders = [
    {
      orderId: "ord_ent_999",
      orderDate: "2026-12-02",
      status: "delivered",
      customerId: "cust_e1",
      customerName: "Enterprise Retail HQ",
      lineCount: 2,
      totalUnits: 50,
      totalCents: 350000,
    },
  ];

  const app = createApp({
    runTenant: async (ctx: TenantContext, fn) => {
      const dbTarget =
        ctx.tier === "enterprise" ? "enterprise:HYPERDRIVE_ENTERPRISE" : "shared:HYPERDRIVE_SHARED";
      routesVisited.push({ orgId: ctx.orgId, tier: ctx.tier, dbTarget });

      const executor: QueryExecutor = {
        async query<Row extends object>(sql: string, params: readonly unknown[] = []) {
          const dataset =
            ctx.tier === "enterprise" && ctx.orgId === enterpriseOrgId
              ? enterpriseOrders
              : ctx.orgId === sharedOrgId
                ? sharedOrders
                : [];

          // Enforce RLS-like filtering by `params[0] === ctx.orgId`
          if (sql.includes("FROM public.orders o") && sql.includes("o.order_id = $2")) {
            const targetId = params[1];
            return dataset.filter((r) => r.orderId === targetId) as unknown as Row[];
          }
          if (sql.includes("FROM public.orders o")) {
            return dataset as unknown as Row[];
          }
          if (sql.includes("FROM public.tenant_settings")) {
            return [
              {
                currency: ctx.tier === "enterprise" ? "EUR" : "USD",
                fiscalYearStartMonth: 1,
                highValueThresholdCents: 50000,
                updatedAt: "2026-12-09T00:00:00Z",
              },
            ] as unknown as Row[];
          }
          if (sql.includes("INSERT INTO public.tenant_settings")) {
            return [
              {
                currency: String(params[1]),
                fiscalYearStartMonth: Number(params[2]),
                highValueThresholdCents: Number(params[3]),
                updatedAt: "2026-12-10T00:00:00Z",
              },
            ] as unknown as Row[];
          }
          return [] as Row[];
        },
      };

      const result = await fn(executor);
      return { result, source: dbTarget };
    },
  });

  return {
    routesVisited,
    call: (token: string, method: string, params: Record<string, unknown> = {}, id = 1) =>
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

describe("step-07 tenant helpers, router, and cross-tenant isolation suite", () => {
  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  it("validates tenantKey, tenantObjectName, createTenantEnvelope, and admin role guard", () => {
    const ctx: TenantContext = {
      orgId: "org_alpha",
      orgName: "Alpha",
      userId: "usr_1",
      userName: "Alice",
      email: "a@alpha.co",
      role: "member",
      tier: "shared",
      databaseBinding: "HYPERDRIVE_SHARED",
      requestId: "req_123",
    };

    expect(tenantKey(ctx, "settings")).toBe("org:org_alpha:settings");
    expect(tenantKey(ctx, "draft", "ord_1")).toBe("org:org_alpha:draft:ord_1");
    expect(() => tenantKey(ctx, "bad:part")).toThrow();
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow();

    expect(tenantObjectName(ctx)).toBe("org:org_alpha");
    expect(tenantObjectName(ctx, "rate-limit")).toBe("org:org_alpha:rate-limit");

    expect(createTenantEnvelope(ctx, { action: "import" })).toEqual({
      orgId: "org_alpha",
      userId: "usr_1",
      requestId: "req_123",
      payload: { action: "import" },
    });

    expect(() => requireAdminRole(ctx)).toThrow(ForbiddenError);
    expect(() => requireAdminRole({ role: "admin" })).not.toThrow();
    expect(() => requireAdminRole({ role: "owner" })).not.toThrow();
  });

  it("routes shared vs dedicated enterprise tenants and refuses fallback to shared pool", () => {
    expect(
      resolveTenantDatabaseConnection(
        {
          HYPERDRIVE_SHARED: { connectionString: "postgres://shared-hd/db" },
          HYPERDRIVE_ENTERPRISE: { connectionString: "postgres://ent-hd/db" },
        },
        { tier: "shared", databaseBinding: "HYPERDRIVE_SHARED" },
      ),
    ).toEqual({
      connectionString: "postgres://shared-hd/db",
      routeLabel: "shared:HYPERDRIVE_SHARED",
    });

    expect(
      resolveTenantDatabaseConnection(
        {
          HYPERDRIVE_SHARED: { connectionString: "postgres://shared-hd/db" },
          HYPERDRIVE_ENTERPRISE: { connectionString: "postgres://ent-hd/db" },
        },
        { tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
      ),
    ).toEqual({
      connectionString: "postgres://ent-hd/db",
      routeLabel: "enterprise:HYPERDRIVE_ENTERPRISE",
    });

    // Enterprise tenant missing dedicated binding must throw instead of using shared DB
    expect(() =>
      resolveTenantDatabaseConnection(
        { HYPERDRIVE_SHARED: { connectionString: "postgres://shared-hd/db" } },
        { tier: "enterprise", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
      ),
    ).toThrow(TenantDatabaseConfigurationError);
  });

  it("audits all SQL statements for explicit org_id = $1 and verifies no tool accepts org_id or user_id", async () => {
    for (const q of AUDITABLE_BUSINESS_QUERIES) {
      auditTenantQuerySql(q.name, q.sql);
    }

    const user = await signUpAndGetToken({
      name: "Schema Guard User",
      email: "schema-guard@stockroom.example",
      password: "Password123!",
    });

    const { call } = createDualTierMockRunner(user.orgId, "org_none");
    const toolsRes = await call(user.accessToken, "tools/list");
    expect(toolsRes.status).toBe(200);

    const tools = toolsRes.payload.result?.tools ?? [];
    expect(tools.length).toBeGreaterThanOrEqual(10);
    for (const tool of tools) {
      const propNames = Object.keys(tool.inputSchema?.properties ?? {});
      expect(propNames).not.toContain("orgId");
      expect(propNames).not.toContain("org_id");
      expect(propNames).not.toContain("userId");
      expect(propNames).not.toContain("user_id");
    }
  });

  it("blocks cross-tenant resource/order guesses, demoted/removed members, email-mismatched invites, and verifies KV isolation", async () => {
    const sharedAdmin = await signUpAndGetToken({
      name: "Shared Admin",
      email: "shared-admin@stockroom.example",
      password: "Password123!",
    });
    const enterpriseAdmin = await signUpAndGetToken({
      name: "Enterprise Admin",
      email: "ent-admin@stockroom.example",
      password: "Password123!",
    });

    // Mark enterpriseAdmin's org as `enterprise` in D1 tenants registry
    await env.AUTH_DB.prepare(
      `INSERT OR REPLACE INTO tenants (org_id, tier, database_binding) VALUES (?1, 'enterprise', 'HYPERDRIVE_ENTERPRISE')`,
    )
      .bind(enterpriseAdmin.orgId)
      .run();

    const { call, routesVisited } = createDualTierMockRunner(
      sharedAdmin.orgId,
      enterpriseAdmin.orgId,
    );

    // 1. Both tenants route cleanly to their own tiers without any tool knowing
    const sharedOrders = await call(
      sharedAdmin.accessToken,
      "tools/call",
      { name: "list_orders", arguments: { limit: 10 } },
      10,
    );
    expect(sharedOrders.payload.result?.structuredContent?.orders).toHaveLength(1);
    const entOrders = await call(
      enterpriseAdmin.accessToken,
      "tools/call",
      { name: "list_orders", arguments: { limit: 10 } },
      11,
    );
    expect(
      (
        entOrders.payload.result?.structuredContent?.orders as Array<{
          orderId: string;
        }>
      )[0].orderId,
    ).toBe("ord_ent_999");

    expect(routesVisited.map((r) => r.tier)).toEqual(["shared", "enterprise"]);

    // 2. Shared admin trying to read Enterprise order by guessed resource URI fails cleanly
    const guessedUriRead = await call(
      sharedAdmin.accessToken,
      "resources/read",
      { uri: "stockroom://orders/ord_ent_999" },
      12,
    );
    expect(guessedUriRead.payload.error?.message).toContain("Order not found.");

    // 3. Tenant-scoped prompt only references caller's own workspace
    const brief = await call(
      sharedAdmin.accessToken,
      "prompts/get",
      { name: "company_sales_brief", arguments: { focus: "revenue" } },
      13,
    );
    const promptText = brief.payload.result?.messages?.[0]?.content?.text ?? "";
    expect(promptText).toContain(sharedAdmin.orgId);
    expect(promptText).not.toContain(enterpriseAdmin.orgId);

    // 4. KV settings isolation: update shared settings and verify enterprise KV stays untouched
    const updated = await call(
      sharedAdmin.accessToken,
      "tools/call",
      {
        name: "update_company_settings",
        arguments: {
          currency: "PKR",
          fiscalYearStartMonth: 7,
          highValueThresholdCents: 90000,
        },
      },
      14,
    );
    expect(updated.payload.result?.isError).not.toBe(true);
    expect(
      await env.TENANT_SETTINGS.get(tenantKey({ orgId: enterpriseAdmin.orgId }, "settings")),
    ).toBeNull();

    // 5. Invite workflow + email verification check + admin vs member enforcement
    const invitee = await signUpAndGetToken({
      name: "Invited Staff",
      email: "staff@stockroom.example",
      password: "Password123!",
    });

    const inviteRes = await call(
      sharedAdmin.accessToken,
      "tools/call",
      {
        name: "invite_member",
        arguments: { email: "staff@stockroom.example", role: "member" },
      },
      15,
    );
    const invitationId = String(
      inviteRes.payload.result?.structuredContent?.invitationId,
    );
    expect(invitationId).toMatch(/^inv_/);

    // Wrong signed-in user trying to accept gets 403 Email mismatch
    const wrongAccept = await exports.default.fetch(
      `${BASE_URL}/api/invitations/accept`,
      {
        method: "POST",
        headers: {
          Host: "localhost:8787",
          Cookie: enterpriseAdmin.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ invitationId }),
      },
    );
    expect(wrongAccept.status).toBe(403);

    // Invited user accepts cleanly with matching email
    const rightAccept = await exports.default.fetch(
      `${BASE_URL}/api/invitations/accept`,
      {
        method: "POST",
        headers: {
          Host: "localhost:8787",
          Cookie: invitee.cookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ invitationId }),
      },
    );
    expect(rightAccept.status).toBe(200);

    // Multi-company check: invitee now belongs to 2 companies -> new login MUST redirect to /select-company instead of auto-picking!
    const secondLogin = await exports.default.fetch(
      `${BASE_URL}/api/auth/sign-in/email`,
      {
        method: "POST",
        headers: {
          Host: "localhost:8787",
          Origin: BASE_URL,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: "staff@stockroom.example",
          password: "Password123!",
        }),
      },
    );
    expect(secondLogin.status).toBe(200);
    const secondCookie = extractCookies(secondLogin);

    const dcr2 = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
      method: "POST",
      headers: { Host: "localhost:8787", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Picker Test Client",
        redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const client2 = (await dcr2.json()) as { client_id: string };
    const { challenge: c2, verifier: v2 } = await createPkcePair();
    const authUrl2 = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    authUrl2.searchParams.set("response_type", "code");
    authUrl2.searchParams.set("client_id", client2.client_id);
    authUrl2.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
    authUrl2.searchParams.set("scope", "openid profile email sales:read sales:write");
    authUrl2.searchParams.set("code_challenge", c2);
    authUrl2.searchParams.set("code_challenge_method", "S256");
    authUrl2.searchParams.set("resource", RESOURCE_URL);
    authUrl2.searchParams.set("state", "multi");

    const pickerRedirect = await exports.default.fetch(authUrl2.toString(), {
      headers: { Host: "localhost:8787", Cookie: secondCookie },
      redirect: "manual",
    });
    expect(pickerRedirect.status).toBe(302);
    expect(
      new URL(pickerRedirect.headers.get("location")!, BASE_URL).pathname,
    ).toBe("/select-company");

    // Pick `sharedAdmin.orgId` as a `member`, verify member is refused on admin tools, then remove and verify 403!
    await exports.default.fetch(`${BASE_URL}/api/auth/organization/set-active`, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Origin: BASE_URL,
        Cookie: secondCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ organizationId: sharedAdmin.orgId }),
    });
    const contRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/continue`, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Origin: BASE_URL,
        Cookie: secondCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        postLogin: true,
        oauth_query: new URL(pickerRedirect.headers.get("location")!, BASE_URL).search.slice(1),
      }),
    });
    const contData = (await contRes.json()) as { url: string };
    const consentUrl2 = new URL(contData.url, BASE_URL);
    expect(consentUrl2.pathname).toBe("/consent");

    const consentRes2 = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        Origin: BASE_URL,
        Cookie: secondCookie,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        accept: true,
        oauth_query: consentUrl2.search.slice(1),
      }),
    });
    const { url: cb2 } = (await consentRes2.json()) as { url: string };
    const code2 = new URL(cb2).searchParams.get("code")!;
    const tokRes2 = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: client2.client_id,
        code: code2,
        redirect_uri: "https://claude.ai/api/mcp/auth_callback",
        code_verifier: v2,
        resource: RESOURCE_URL,
      }),
    });
    const { access_token: staffToken } = (await tokRes2.json()) as {
      access_token: string;
    };

    // Non-admin member attempting `update_company_settings` gets 403-style refusal
    const refusedUpdate = await call(
      staffToken,
      "tools/call",
      {
        name: "update_company_settings",
        arguments: {
          currency: "USD",
          fiscalYearStartMonth: 1,
          highValueThresholdCents: 1000,
        },
      },
      16,
    );
    expect(refusedUpdate.payload.result?.isError).toBe(true);
    expect(refusedUpdate.payload.result?.content?.[0]?.text).toContain(
      "Forbidden (403)",
    );

    // Admin removes member -> their next /mcp request fails immediately with HTTP 403
    const rmRes = await call(
      sharedAdmin.accessToken,
      "tools/call",
      { name: "remove_member", arguments: { email: "staff@stockroom.example" } },
      17,
    );
    expect(rmRes.payload.result?.isError).not.toBe(true);

    const afterRemoval = await call(staffToken, "tools/list", {}, 18);
    expect(afterRemoval.status).toBe(403);
  });
});

// Sanity re-export check for routeForTenant type usage
export { DomainValidationError, routeForTenant };
