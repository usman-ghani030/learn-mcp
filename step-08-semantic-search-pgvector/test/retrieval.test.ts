/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import mig008 from "../db/migrations/008_pgvector.sql?raw";
import mig009 from "../db/migrations/009_hnsw_index.sql?raw";
import { type QueryExecutor } from "../src/db/client.js";
import { AUDITABLE_BUSINESS_QUERIES } from "../src/db/queries.js";
import { AUDITABLE_RETRIEVAL_QUERIES } from "../src/db/retrieval.js";
import {
  cosineSimilarity,
  deterministicTestEmbed,
  EMBEDDING_DIMENSIONS,
  splitPolicyIntoRules,
  validateVector,
} from "../src/embeddings/embedder.js";
import { createApp } from "../src/index.js";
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
      annotations?: { readOnlyHint?: boolean };
    }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

function parsePgVector(literal: string): number[] {
  return JSON.parse(literal) as number[];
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
      client_name: "Vitest Step 8 Client",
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
  authUrl.searchParams.set("state", "step8-state");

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

describe("step-08 pgvector search, citations, abstention, and RLS", () => {
  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  it("validates 1024-dim vectors, rule splitting, and rejects oversized documents", () => {
    const vec = deterministicTestEmbed("discount for first-time customers");
    expect(vec).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(() => validateVector(new Array(768).fill(0.1))).toThrow(/1024/);

    const rules = splitPolicyIntoRules(`# Returns\n1. Unopened within 30 days.\n2. Opened only if damaged.`);
    expect(rules).toHaveLength(2);
    expect(rules[0].line).toBe(1);

    expect(() => splitPolicyIntoRules("x".repeat(20_001))).toThrow(/20,000-character/);
  });

  it("verifies migrations 008 & 009 enable pgvector, HNSW indexes, forced RLS, and org_id queries", () => {
    expect(mig008).toContain("CREATE EXTENSION IF NOT EXISTS vector");
    expect(mig008).toContain("embedding vector(1024) NOT NULL");
    expect(mig008).toContain("ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY");
    expect(mig008).toContain("ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY");
    expect(mig008).toContain("REVOKE TRUNCATE ON public.policy_documents");
    expect(mig009).toContain("USING hnsw (embedding vector_cosine_ops)");
    expect(mig009).toContain("USING gin (search_tsv)");

    for (const q of [...AUDITABLE_BUSINESS_QUERIES, ...AUDITABLE_RETRIEVAL_QUERIES]) {
      expect(q.sql).toMatch(/\borg_id\b/i);
      expect(q.sql).toContain("$1");
    }
  });

  it("cites exact rules, abstains off-topic, isolates tenants across searches, finds cold-chain products, and restricts add_policy_document to admins", async () => {
    const companyA = await signUpAndGetToken({
      name: "Standard Dist",
      email: "company-a@stockroom.example",
      password: "Password123!",
    });
    const companyB = await signUpAndGetToken({
      name: "Strict Ent",
      email: "company-b@stockroom.example",
      password: "Password123!",
    });

    // In-memory pgvector-style store strictly keyed by `ctx.orgId` (simulating forced RLS + `<=>`)
    const passageStore: Array<{
      orgId: string;
      documentId: string;
      title: string;
      sourceName: string;
      line: number;
      content: string;
      embedding: number[];
    }> = [
      {
        orgId: companyA.orgId,
        documentId: "discounts.md",
        title: "Standard Sales Discount Policy",
        sourceName: "policies/standard/discounts.md",
        line: 2,
        content:
          "First-time new customers qualify for a one-time 10% welcome discount on their initial invoice only; any 15% discount requires written manager approval.",
        embedding: deterministicTestEmbed(
          "First-time new customers qualify for a one-time 10% welcome discount on their initial invoice only; any 15% discount requires written manager approval.",
        ),
      },
      {
        orgId: companyB.orgId,
        documentId: "discounts.md",
        title: "Enterprise Sales Discount Policy",
        sourceName: "policies/enterprise/discounts.md",
        line: 1,
        content:
          "Automated pricing caps sales representative discounts at a strict 5% maximum across all enterprise accounts.",
        embedding: deterministicTestEmbed(
          "Automated pricing caps sales representative discounts at a strict 5% maximum across all enterprise accounts.",
        ),
      },
    ];

    const productStore = [
      {
        orgId: companyA.orgId,
        productId: "prod_07",
        sku: "COLD-24L",
        name: "Cold-Chain Insulated Transport Cooler 24L",
        description:
          "Medical-grade insulated transport cooler box designed for keeping vaccines, insulin, and perishable biological shipments cold between 2C and 8C during transit.",
        catalogPriceCents: 18500,
        embedding: deterministicTestEmbed(
          "Cold-Chain Insulated Transport Cooler 24L: Medical-grade insulated transport cooler box designed for keeping vaccines, insulin, and perishable biological shipments cold between 2C and 8C during transit.",
        ),
      },
    ];

    const app = createApp({
      runTenant: async (ctx: TenantContext, fn) => {
        const db: QueryExecutor = {
          async query<Row extends object>(sql: string, params: readonly unknown[] = []) {
            const orgId = String(params[0]);
            expect(orgId).toBe(ctx.orgId);

            if (sql.includes("SELECT") && sql.includes("FROM public.policy_passages")) {
              const qVec = parsePgVector(String(params[1]));
              return passageStore
                .filter((p) => p.orgId === orgId)
                .map((p) => ({
                  documentId: p.documentId,
                  title: p.title,
                  sourceName: p.sourceName,
                  line: p.line,
                  content: p.content,
                  similarity: cosineSimilarity(qVec, p.embedding),
                }))
                .sort((a, b) => b.similarity - a.similarity)
                .slice(0, 3) as unknown as Row[];
            }

            if (sql.includes("FROM public.products p")) {
              const qVec = parsePgVector(String(params[1]));
              const skuGuess = String(params[2]).toLowerCase();
              return productStore
                .filter((p) => p.orgId === orgId)
                .map((p) => ({
                  productId: p.productId,
                  sku: p.sku,
                  name: p.name,
                  description: p.description,
                  catalogPriceCents: p.catalogPriceCents,
                  similarity: cosineSimilarity(qVec, p.embedding),
                  keywordMatch: p.sku.toLowerCase() === skuGuess,
                }))
                .sort((a, b) => b.similarity - a.similarity) as unknown as Row[];
            }

            if (sql.includes("INSERT INTO public.policy_documents")) {
              return [{ version: 1 }] as unknown as Row[];
            }

            if (sql.includes("DELETE FROM public.policy_passages")) {
              const docId = String(params[1]);
              for (let i = passageStore.length - 1; i >= 0; i--) {
                if (passageStore[i].orgId === orgId && passageStore[i].documentId === docId) {
                  passageStore.splice(i, 1);
                }
              }
              return [] as Row[];
            }

            if (sql.includes("INSERT INTO public.policy_passages")) {
              passageStore.push({
                orgId,
                documentId: String(params[1]),
                title: "Uploaded Policy",
                sourceName: `uploaded/${String(params[1])}`,
                line: Number(params[2]),
                content: String(params[3]),
                embedding: parsePgVector(String(params[4])),
              });
              return [] as Row[];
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

    // 1. Standard Company A asks discount question -> gets 10% welcome discount cited at discounts.md line 2
    const ansA = await call(
      companyA.accessToken,
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "Can I give a 15% discount to a new customer?" },
      },
      1,
    );
    const scA = ansA.payload.result?.structuredContent as {
      abstained: boolean;
      passages: Array<{ documentId: string; line: number; content: string }>;
    };
    expect(scA.abstained).toBe(false);
    expect(scA.passages[0].documentId).toBe("discounts.md");
    expect(scA.passages[0].line).toBe(2);
    expect(scA.passages[0].content).toContain("10% welcome discount");
    expect(scA.passages.some((p) => p.content.includes("5% maximum"))).toBe(false);

    // 2. Enterprise Company B asks same question -> gets strict 5% policy ONLY, never Company A's 10% rule!
    const ansB = await call(
      companyB.accessToken,
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "Can I give a 15% discount to a new customer?" },
      },
      2,
    );
    const scB = ansB.payload.result?.structuredContent as {
      abstained: boolean;
      passages: Array<{ content: string }>;
    };
    expect(scB.abstained).toBe(false);
    expect(scB.passages[0].content).toContain("5% maximum");
    expect(scB.passages.some((p) => p.content.includes("10% welcome discount"))).toBe(false);

    // 3. Off-topic question cleanly abstains below threshold
    const abstainRes = await call(
      companyA.accessToken,
      "tools/call",
      {
        name: "search_sales_policy",
        arguments: { query: "Where is the CEO parking spot in the basement?" },
      },
      3,
    );
    const scAbstain = abstainRes.payload.result?.structuredContent as {
      abstained: boolean;
      passages: unknown[];
    };
    expect(scAbstain.abstained).toBe(true);
    expect(scAbstain.passages).toEqual([]);

    // 4. find_products matches cold-chain vaccine box by meaning AND SKU code
    const prodMeaning = await call(
      companyA.accessToken,
      "tools/call",
      {
        name: "find_products",
        arguments: { query: "something for keeping vaccines cold" },
      },
      4,
    );
    const scProd = prodMeaning.payload.result?.structuredContent as {
      products: Array<{ sku: string }>;
    };
    expect(scProd.products[0].sku).toBe("COLD-24L");

    // 5. add_policy_document succeeds for admin, fails Forbidden (403) when demoted to member
    const added = await call(
      companyA.accessToken,
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "shipping.md",
          title: "Cold Chain Shipping Rules",
          content: "1. Pack vaccine boxes with two sub-zero thermal gel bricks before dispatch.",
        },
      },
      5,
    );
    expect(
      added.payload.result?.isError,
      JSON.stringify(added.payload),
    ).not.toBe(true);

    // Demote admin in D1 -> next call returns Forbidden (403)
    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE userId = ?1`)
      .bind(companyA.userId)
      .run();

    const denied = await call(
      companyA.accessToken,
      "tools/call",
      {
        name: "add_policy_document",
        arguments: {
          documentId: "shipping.md",
          title: "Cold Chain Shipping Rules",
          content: "1. Unauthorized edit should fail with 403.",
        },
      },
      6,
    );
    expect(denied.payload.result?.isError).toBe(true);
    expect(denied.payload.result?.content?.[0]?.text).toContain("Forbidden (403)");
  });
});
