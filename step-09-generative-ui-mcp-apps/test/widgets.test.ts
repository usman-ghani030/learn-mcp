/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { type QueryExecutor } from "../src/db/client.js";
import { AUDITABLE_BUSINESS_QUERIES } from "../src/db/queries.js";
import { createApp } from "../src/index.js";
import {
  ORDER_FORM_URI,
  ORDERS_TABLE_URI,
  SALES_CHART_URI,
} from "../src/resources/ui.js";
import type { TenantContext } from "../src/tenant/context.js";

const BASE_URL = "http://localhost:8787";
const RESOURCE_URL = `${BASE_URL}/mcp`;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: {
    tools?: Array<{
      name: string;
      inputSchema?: { properties?: Record<string, unknown> };
      _meta?: Record<string, unknown>;
    }>;
    resources?: Array<{ uri: string; name: string; mimeType?: string }>;
    contents?: Array<{ uri: string; mimeType?: string; text?: string; _meta?: Record<string, unknown> }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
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
}) {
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

  const dcrRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
    method: "POST",
    headers: { Host: "localhost:8787", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Vitest Step 9 Client",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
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
  authUrl.searchParams.set("state", "step9-state");

  const authRes = await exports.default.fetch(authUrl.toString(), {
    headers: { Host: "localhost:8787", Cookie: cookie },
    redirect: "manual",
  });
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
  const { access_token } = (await tokenRes.json()) as { access_token: string };

  return {
    userId: user.id,
    orgId: membership!.organizationId,
    accessToken: access_token,
  };
}

describe("step-09 MCP Apps React widgets, ui:// resources, and tenant isolation", () => {
  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  it("audits all SQL statements and serves standalone widget preview routes", async () => {
    for (const q of AUDITABLE_BUSINESS_QUERIES) {
      expect(q.sql).toMatch(/\borg_id\b/i);
      expect(q.sql).toContain("$1");
    }

    for (const slug of ["orders-table", "sales-chart", "order-form"]) {
      const res = await exports.default.fetch(
        `${BASE_URL}/widget-preview/${slug}`,
        { headers: { Host: "localhost:8787" } },
      );
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
      const html = await res.text();
      expect(html.toLowerCase()).toContain("<!doctype html>");
      expect(html).not.toContain("https://esm.sh");
      expect(html).not.toContain("window.openai");
    }
  });

  it("registers all 3 ui:// resources and links list_orders, get_sales_summary, open_order_form, and create_order with tenant isolation", async () => {
    const companyA = await signUpAndGetToken({
      name: "UI Company A",
      email: "ui-a@stockroom.example",
      password: "Password123!",
    });
    const companyB = await signUpAndGetToken({
      name: "UI Company B",
      email: "ui-b@stockroom.example",
      password: "Password123!",
    });

    const recordedOrgIds: string[] = [];
    const app = createApp({
      runTenant: async (ctx: TenantContext, fn) => {
        recordedOrgIds.push(ctx.orgId);
        const db: QueryExecutor = {
          async query<Row extends object>(sql: string, params: readonly unknown[] = []) {
            expect(params[0]).toBe(ctx.orgId);

            if (sql.includes("FROM public.orders o") && sql.includes("LIMIT $9")) {
              if (ctx.orgId !== companyA.orgId) return [] as Row[];
              return [
                {
                  orderId: "ord_ui_01",
                  orderDate: "2026-12-10",
                  status: "confirmed",
                  customerId: "cust_01",
                  customerName: "Karachi Foods",
                  lineCount: 1,
                  totalUnits: 10,
                  totalCents: 48000,
                },
              ] as unknown as Row[];
            }

            if (sql.includes("FROM public.customers")) {
              if (ctx.orgId !== companyA.orgId) return [] as Row[];
              return [
                { customerId: "cust_01", name: "Karachi Foods", city: "Karachi" },
              ] as unknown as Row[];
            }

            if (sql.includes("FROM public.products")) {
              if (ctx.orgId !== companyA.orgId) return [] as Row[];
              return [
                {
                  productId: "prod_01",
                  sku: "RICE-25",
                  name: "Basmati Rice 25kg",
                  catalogPriceCents: 4800,
                },
              ] as unknown as Row[];
            }

            if (sql.includes("GROUP BY")) {
              return [
                {
                  group_key: "2026-12",
                  label: "2026-12",
                  order_count: ctx.orgId === companyA.orgId ? 1 : 0,
                  total_units: ctx.orgId === companyA.orgId ? 10 : 0,
                  revenue_cents: ctx.orgId === companyA.orgId ? 48000 : 0,
                },
              ] as unknown as Row[];
            }

            if (sql.includes("revenueCents")) {
              return [
                {
                  orderCount: ctx.orgId === companyA.orgId ? 1 : 0,
                  totalUnits: ctx.orgId === companyA.orgId ? 10 : 0,
                  revenueCents: ctx.orgId === companyA.orgId ? 48000 : 0,
                },
              ] as unknown as Row[];
            }

            return [] as Row[];
          },
        };
        const result = await fn(db);
        return { result, source: "test" };
      },
    });

    const call = (token: string, method: string, params: Record<string, unknown> = {}, id = 1) =>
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
      );

    // 1. Verify tools carry standard `_meta.ui.resourceUri` and zero org_id/user_id parameters
    const toolsRes = await call(companyA.accessToken, "tools/list", {}, 1);
    const tools = toolsRes.payload.result?.tools ?? [];
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(
      (byName.list_orders?._meta as { ui?: { resourceUri?: string } })?.ui
        ?.resourceUri,
    ).toBe(ORDERS_TABLE_URI);
    expect(
      (byName.get_sales_summary?._meta as { ui?: { resourceUri?: string } })?.ui
        ?.resourceUri,
    ).toBe(SALES_CHART_URI);
    expect(
      (byName.open_order_form?._meta as { ui?: { resourceUri?: string } })?.ui
        ?.resourceUri,
    ).toBe(ORDER_FORM_URI);
    expect(
      (byName.create_order?._meta as { ui?: { resourceUri?: string } })?.ui
        ?.resourceUri,
    ).toBe(ORDER_FORM_URI);

    for (const t of tools) {
      const keys = Object.keys(t.inputSchema?.properties ?? {});
      expect(keys).not.toContain("orgId");
      expect(keys).not.toContain("org_id");
      expect(keys).not.toContain("userId");
      expect(keys).not.toContain("user_id");
    }

    // 2. Verify all 3 ui:// resources read cleanly with `text/html;profile=mcp-app`
    for (const uri of [ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI]) {
      const res = await call(companyA.accessToken, "resources/read", { uri }, 2);
      const item = res.payload.result?.contents?.[0];
      expect(item?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(item?.text).toContain("<!doctype html>");
    }

    // 3. Company A sees its own orders & form catalog; Company B sees empty isolation
    const ordersA = await call(
      companyA.accessToken,
      "tools/call",
      { name: "list_orders", arguments: { limit: 10 } },
      3,
    );
    expect(ordersA.payload.result?.structuredContent?.orders).toHaveLength(1);

    const formA = await call(
      companyA.accessToken,
      "tools/call",
      { name: "open_order_form", arguments: {} },
      4,
    );
    expect(formA.payload.result?.structuredContent?.customers).toHaveLength(1);
    expect(formA.payload.result?.structuredContent?.products).toHaveLength(1);

    const ordersB = await call(
      companyB.accessToken,
      "tools/call",
      { name: "list_orders", arguments: { limit: 10 } },
      5,
    );
    expect(ordersB.payload.result?.structuredContent?.orders).toHaveLength(0);
    expect(recordedOrgIds).toContain(companyA.orgId);
    expect(recordedOrgIds).toContain(companyB.orgId);
  });
});
