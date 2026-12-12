/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { env, exports } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { createCimdMetadataFetch } from "../src/auth/cimd-fetch.js";

const BASE_URL = "http://localhost:8787";
const RESOURCE_URL = `${BASE_URL}/mcp`;

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: {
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

async function callAuthedMcp(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
): Promise<{ status: number; payload: JsonRpcResponse }> {
  const response = await exports.default.fetch(`${BASE_URL}/mcp`, {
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
  });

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

/**
 * Signs up a user via Better Auth, runs the full OAuth 2.1 PKCE authorization
 * code flow against the Worker, and returns the user ID, org ID, and JWT token.
 */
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
        client_name: "Vitest MCP Client",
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
  authUrl.searchParams.set("scope", "openid profile email notes:read notes:write");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("resource", RESOURCE_URL);
  authUrl.searchParams.set("state", "test-state");

  const authRes = await exports.default.fetch(authUrl.toString(), {
    headers: {
      Host: "localhost:8787",
      Cookie: cookie,
    },
    redirect: "manual",
  });
  expect(authRes.status).toBe(302);
  const consentLocation = new URL(authRes.headers.get("location")!, BASE_URL);
  expect(consentLocation.pathname).toBe("/consent");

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
  const callbackUrl = new URL(consentData.url);
  const code = callbackUrl.searchParams.get("code");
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
  expect(tokenData.access_token).toBeTruthy();

  return {
    userId,
    orgId,
    accessToken: tokenData.access_token,
  };
}

describe("learn-mcp-step-04 Better Auth + D1 + tenant isolation", () => {
  beforeAll(async () => {
    const migrations = (
      env as unknown as { TEST_MIGRATIONS: D1Migration[] }
    ).TEST_MIGRATIONS;
    await applyD1Migrations(env.AUTH_DB, migrations);
  });

  it("returns 401 with WWW-Authenticate discovery on unauthenticated /mcp and serves OAuth metadata", async () => {
    const unauth = await exports.default.fetch(`${BASE_URL}/mcp`, {
      method: "POST",
      headers: {
        Host: "localhost:8787",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      }),
    });

    expect(unauth.status).toBe(401);
    const wwwAuth = unauth.headers.get("www-authenticate") ?? "";
    expect(wwwAuth).toContain("Bearer");
    expect(wwwAuth).toContain(
      `resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`,
    );

    const prm = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-protected-resource/mcp`,
      { headers: { Host: "localhost:8787" } },
    );
    expect(prm.status).toBe(200);
    await expect(prm.json()).resolves.toMatchObject({
      resource: RESOURCE_URL,
      authorization_servers: [`${BASE_URL}/api/auth`],
    });

    const asm = await exports.default.fetch(
      `${BASE_URL}/.well-known/oauth-authorization-server`,
      { headers: { Host: "localhost:8787" } },
    );
    expect(asm.status).toBe(200);
    await expect(asm.json()).resolves.toMatchObject({
      client_id_metadata_document_supported: true,
      registration_endpoint: `${BASE_URL}/api/auth/oauth2/register`,
    });
  });

  it("isolates notes per company+user, enforces admin role on list_company_members, and revokes access immediately on removal", async () => {
    const alice = await signUpAndGetMcpToken({
      name: "Alice Admin",
      email: "alice@stockroom.test",
      password: "Password123!",
    });

    const bob = await signUpAndGetMcpToken({
      name: "Bob Other",
      email: "bob@othercompany.test",
      password: "Password123!",
    });

    // Alice creates a note in her company.
    const createAliceNote = await callAuthedMcp(alice.accessToken, "tools/call", {
      name: "create_note",
      arguments: {
        account: "Karachi Foods",
        title: "Confidential quote",
        body: "Special discount 12% for Q4.",
        category: "order",
      },
    });
    expect(createAliceNote.status).toBe(200);
    const aliceNoteId = (
      createAliceNote.payload.result?.structuredContent?.note as { id: string }
    ).id;

    // Bob cannot list, read, delete, or fetch resource for Alice's note.
    const bobList = await callAuthedMcp(bob.accessToken, "tools/call", {
      name: "list_notes",
      arguments: {},
    });
    expect(bobList.payload.result?.structuredContent?.notes).toEqual([]);

    const bobGet = await callAuthedMcp(bob.accessToken, "tools/call", {
      name: "get_note",
      arguments: { id: aliceNoteId },
    });
    expect(bobGet.payload.result?.isError).toBe(true);

    const bobDelete = await callAuthedMcp(bob.accessToken, "tools/call", {
      name: "delete_note",
      arguments: { id: aliceNoteId },
    });
    expect(bobDelete.payload.result?.isError).toBe(true);

    const bobResource = await callAuthedMcp(bob.accessToken, "resources/read", {
      uri: `note://${aliceNoteId}`,
    });
    expect(bobResource.payload.error).toBeDefined();

    // Add Charlie as a regular `member` inside Alice's company, and point his session to Alice's company.
    const charlie = await signUpAndGetMcpToken({
      name: "Charlie Member",
      email: "charlie@stockroom.test",
      password: "Password123!",
    });

    await env.AUTH_DB.prepare(
      `UPDATE member SET organizationId = ?1, role = 'member' WHERE userId = ?2`,
    )
      .bind(alice.orgId, charlie.userId)
      .run();

    // Charlie signs in again (or updates his token's org) via fresh token with Alice's orgId in session.
    const signInCharlie = await exports.default.fetch(
      `${BASE_URL}/api/auth/sign-in/email`,
      {
        method: "POST",
        headers: {
          Host: "localhost:8787",
          Origin: BASE_URL,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          email: "charlie@stockroom.test",
          password: "Password123!",
        }),
      },
    );
    const charlieCookie = extractCookies(signInCharlie);
    const { verifier, challenge } = await createPkcePair();
    const dcrCharlie = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/register`,
      {
        method: "POST",
        headers: { Host: "localhost:8787", "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Charlie Client",
          redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
          grant_types: ["authorization_code"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
      },
    );
    const charlieClient = (await dcrCharlie.json()) as { client_id: string };
    const authUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", charlieClient.client_id);
    authUrl.searchParams.set(
      "redirect_uri",
      "https://claude.ai/api/mcp/auth_callback",
    );
    authUrl.searchParams.set("scope", "openid profile email notes:read notes:write");
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("resource", RESOURCE_URL);
    const authRes = await exports.default.fetch(authUrl.toString(), {
      headers: { Host: "localhost:8787", Cookie: charlieCookie },
      redirect: "manual",
    });
    const consentLoc = new URL(authRes.headers.get("location")!, BASE_URL);
    const consentRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          Host: "localhost:8787",
          Origin: BASE_URL,
          Cookie: charlieCookie,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          accept: true,
          oauth_query: consentLoc.search.slice(1),
        }),
      },
    );
    const consentBody = (await consentRes.json()) as { url: string };
    const code = new URL(consentBody.url).searchParams.get("code")!;
    const tokRes = await exports.default.fetch(
      `${BASE_URL}/api/auth/oauth2/token`,
      {
        method: "POST",
        headers: {
          Host: "localhost:8787",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: charlieClient.client_id,
          code,
          redirect_uri: "https://claude.ai/api/mcp/auth_callback",
          code_verifier: verifier,
          resource: RESOURCE_URL,
        }),
      },
    );
    const charlieToken = ((await tokRes.json()) as { access_token: string })
      .access_token;

    // Even in the same company, Charlie cannot see Alice's personal notes.
    const charlieGetAlice = await callAuthedMcp(charlieToken, "tools/call", {
      name: "get_note",
      arguments: { id: aliceNoteId },
    });
    expect(charlieGetAlice.payload.result?.isError).toBe(true);

    // Admin Alice CAN call list_company_members and sees both Alice and Charlie.
    const aliceMembers = await callAuthedMcp(alice.accessToken, "tools/call", {
      name: "list_company_members",
      arguments: {},
    });
    expect(aliceMembers.payload.result?.isError).not.toBe(true);
    const membersList = aliceMembers.payload.result?.structuredContent
      ?.members as Array<{ email: string; role: string }>;
    expect(membersList.map((m) => m.email)).toEqual([
      "alice@stockroom.test",
      "charlie@stockroom.test",
    ]);

    // Member Charlie CANNOT call list_company_members (403-style error).
    const charlieMembers = await callAuthedMcp(charlieToken, "tools/call", {
      name: "list_company_members",
      arguments: {},
    });
    expect(charlieMembers.status).toBe(200);
    expect(charlieMembers.payload.result?.isError).toBe(true);
    expect(charlieMembers.payload.result?.content?.[0]?.text).toContain(
      "Forbidden (403)",
    );

    // Removing Charlie from D1 member table revokes his access on the very next request.
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE userId = ?1`)
      .bind(charlie.userId)
      .run();

    const charlieAfterRemoval = await callAuthedMcp(charlieToken, "tools/call", {
      name: "list_notes",
      arguments: {},
    });
    expect(charlieAfterRemoval.status).toBe(403);
  });

  it("refuses 301/302/303/307/308 redirects in CIMD metadata fetcher while allowing 304 Not Modified", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const cimdFetch = createCimdMetadataFetch(
        async () =>
          new Response(null, {
            status,
            headers: { Location: "https://attacker.example/evil.json" },
          }),
      );

      await expect(
        cimdFetch("https://chatgpt.com/oauth/client.json"),
      ).rejects.toThrow(`HTTP ${status} redirect`);
    }

    const notModifiedFetch = createCimdMetadataFetch(
      async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response(null, {
          status: 304,
          headers: { ETag: '"v1"' },
        });
      },
    );

    const res304 = await notModifiedFetch(
      "https://chatgpt.com/oauth/client.json",
      { headers: { "If-None-Match": '"v1"' } },
    );
    expect(res304.status).toBe(304);

    await expect(
      notModifiedFetch("http://localhost:8787/client.json"),
    ).rejects.toThrow("Invalid CIMD metadata URL");
  });
});
