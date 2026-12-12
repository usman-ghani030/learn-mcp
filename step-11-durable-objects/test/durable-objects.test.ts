/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { runDurableObjectAlarm } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/client.js";
import { getUserStateStub } from "../src/durable-objects/user-state.js";
import { createServer } from "../src/server.js";
import { tenantUserObjectName, type TenantContext } from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";

interface FakeNeonState {
  failOrders: boolean;
  savedOrders: Array<{
    orgId: string;
    orderId: string;
    customerId: string;
    items: Array<{ lineNumber: number; productId: string; quantity: number }>;
  }>;
}

function createFakeTenantRunner(state: FakeNeonState): TenantRouterRunner {
  return async <T>(
    ctx: TenantContext,
    fn: (db: QueryExecutor) => Promise<T>,
  ): Promise<{ result: T; source: string }> => {
    const db: QueryExecutor = {
      async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
        if (sql.includes("FROM public.customers") && params[1] === "cust_01") {
          return [{ customerId: "cust_01", name: "Al-Noor Pharmacy" } as unknown as R];
        }

        if (sql.includes("INSERT INTO public.order_items")) {
          const [, orderId, lineNumber, quantity, productId] = params as [
            string,
            string,
            number,
            number,
            string,
          ];
          const target = state.savedOrders.find((o) => o.orderId === orderId);
          target?.items.push({ lineNumber, productId, quantity });
          return [] as R[];
        }

        if (sql.includes("FROM public.products")) {
          const requestedIds = (params[1] as string[] | undefined) ?? [];
          const catalog = [
            {
              productId: "prod_01",
              name: "Insulin Cooler Pack",
              catalogPriceCents: 2500,
              active: true,
            },
            {
              productId: "prod_02",
              name: "Sterile Gloves Box",
              catalogPriceCents: 1200,
              active: true,
            },
          ].filter((p) => requestedIds.includes(p.productId));
          return catalog as unknown as R[];
        }

        if (sql.includes("INSERT INTO public.orders")) {
          if (state.failOrders) {
            throw new Error("Simulated transient Neon Postgres outage");
          }
          const [orgId, orderId, customerId] = params as [string, string, string];
          state.savedOrders.push({ orgId, orderId, customerId, items: [] });
          return [] as R[];
        }

        return [] as R[];
      },
    };

    const result = await fn(db);
    return { result, source: "test-neon-stub" };
  };
}

async function callTool(
  ctx: TenantContext,
  runner: TenantRouterRunner,
  toolName: string,
  args: Record<string, unknown> = {},
) {
  const server = createServer(env as unknown as Env, ctx, { runTenant: runner });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);

  const res = await transport.handleRequest(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
    }),
  );

  const payload = (await res.json()) as {
    result?: {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content?: Array<{ type: string; text: string }>;
    };
    error?: { code: number; message: string };
  };
  await transport.close();
  return payload.result!;
}

function makeCtx(orgId: string, userId: string, orgName: string): TenantContext {
  return {
    orgId,
    orgName,
    userId,
    userName: `User ${userId}`,
    email: `${userId}@${orgId}.test`,
    role: "admin",
    tier: "shared",
    databaseBinding: "HYPERDRIVE_SHARED",
    requestId: `req-${crypto.randomUUID()}`,
  };
}

describe("Step 11: Per-user Durable Objects, draft flow, rate limit & alarm", () => {
  it("exposes /health with durableObjectBound=true and rejects unauthenticated /mcp", async () => {
    const healthRes = await exports.default.fetch("https://example.com/health");
    expect(healthRes.status).toBe(200);
    const body = (await healthRes.json()) as {
      server: string;
      durableObjectBound: boolean;
    };
    expect(body.server).toBe("learn-mcp-step-11");
    expect(body.durableObjectBound).toBe(true);

    const mcpRes = await exports.default.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpRes.status).toBe(401);
  });

  it("isolates users with the exact same userId across different companies", async () => {
    const runner = createFakeTenantRunner({ failOrders: false, savedOrders: [] });
    const alphaUser = makeCtx("org_alpha", "shared_user_01", "Alpha Co");
    const betaUser = makeCtx("org_beta", "shared_user_01", "Beta Co");

    expect(tenantUserObjectName(alphaUser)).toBe("org:org_alpha:user:shared_user_01");
    expect(tenantUserObjectName(betaUser)).toBe("org:org_beta:user:shared_user_01");

    await callTool(alphaUser, runner, "add_to_draft", {
      customerId: "cust_01",
      items: [{ productId: "prod_01", quantity: 4 }],
    });

    await callTool(betaUser, runner, "add_to_draft", {
      customerId: "cust_01",
      items: [{ productId: "prod_02", quantity: 9 }],
    });

    const alphaDraft = await callTool(alphaUser, runner, "view_draft");
    const betaDraft = await callTool(betaUser, runner, "view_draft");

    expect((alphaDraft.structuredContent?.draft as { items: Array<{ productId: string; quantity: number }> }).items).toEqual([
      { productId: "prod_01", quantity: 4 },
    ]);
    expect((betaDraft.structuredContent?.draft as { items: Array<{ productId: string; quantity: number }> }).items).toEqual([
      { productId: "prod_02", quantity: 9 },
    ]);

    await callTool(alphaUser, runner, "clear_draft");
    const alphaAfterClear = await callTool(alphaUser, runner, "view_draft");
    const betaAfterClear = await callTool(betaUser, runner, "view_draft");

    expect(alphaAfterClear.structuredContent?.hasDraft).toBe(false);
    expect(betaAfterClear.structuredContent?.hasDraft).toBe(true);
  });

  it("accumulates a draft over multiple calls, preserves it if Neon fails, and clears only after submit succeeds", async () => {
    const state: FakeNeonState = { failOrders: true, savedOrders: [] };
    const runner = createFakeTenantRunner(state);
    const rep = makeCtx("org_flow", "rep_01", "Flow Co");

    await callTool(rep, runner, "add_to_draft", {
      items: [{ productId: "prod_01", quantity: 2 }],
    });
    await callTool(rep, runner, "add_to_draft", {
      customerId: "cust_01",
      items: [
        { productId: "prod_01", quantity: 3 },
        { productId: "prod_02", quantity: 1 },
      ],
    });

    const viewed = await callTool(rep, runner, "view_draft");
    const draft = viewed.structuredContent?.draft as {
      customerId: string;
      items: Array<{ productId: string; quantity: number }>;
    };
    expect(draft.customerId).toBe("cust_01");
    expect(draft.items).toEqual([
      { productId: "prod_01", quantity: 5 },
      { productId: "prod_02", quantity: 1 },
    ]);

    // Failure during Neon save must keep the draft untouched
    const failedSubmit = await callTool(rep, runner, "submit_draft");
    expect(failedSubmit.isError).toBe(true);
    const draftAfterFail = await callTool(rep, runner, "view_draft");
    expect(draftAfterFail.structuredContent?.hasDraft).toBe(true);

    // Recover Neon, submit succeeds, order recorded, and draft cleared
    state.failOrders = false;
    const okSubmit = await callTool(rep, runner, "submit_draft");
    expect(okSubmit.isError).not.toBe(true);
    expect(okSubmit.structuredContent?.draftCleared).toBe(true);
    expect(okSubmit.structuredContent?.totalCents).toBe(5 * 2500 + 1 * 1200);
    expect(state.savedOrders).toHaveLength(1);
    expect(state.savedOrders[0].items).toEqual([
      { lineNumber: 1, productId: "prod_01", quantity: 5 },
      { lineNumber: 2, productId: "prod_02", quantity: 1 },
    ]);

    const draftAfterSuccess = await callTool(rep, runner, "view_draft");
    expect(draftAfterSuccess.structuredContent?.hasDraft).toBe(false);
  });

  it("enforces an exact 20/min write rate limit under truly simultaneous calls and gives clear retry guidance", async () => {
    const runner = createFakeTenantRunner({ failOrders: false, savedOrders: [] });
    const burstUser = makeCtx("org_rate", "burst_user_01", "Burst Co");

    const calls = Array.from({ length: 22 }, () =>
      callTool(burstUser, runner, "add_to_draft", {
        items: [{ productId: "prod_01", quantity: 1 }],
      }),
    );

    const results = await Promise.all(calls);
    const successes = results.filter((r) => !r.isError);
    const rejected = results.filter((r) => r.isError);

    expect(successes).toHaveLength(20);
    expect(rejected).toHaveLength(2);

    const errText = rejected[0].content?.[0]?.text ?? "";
    expect(errText).toContain("Rate limit exceeded (429)");
    expect(errText).toMatch(/wait \d+ second\(s\)/i);
    expect(errText).toContain("Do not retry immediately");

    // Read-only view_draft remains allowed while write-limited
    const readWhileLimited = await callTool(burstUser, runner, "view_draft");
    expect(readWhileLimited.isError).not.toBe(true);
    expect(
      (readWhileLimited.structuredContent?.draft as { items: Array<{ quantity: number }> }).items[0].quantity,
    ).toBe(20);
  });

  it("schedules a 24-hour alarm on UserState and deletes stale drafts when the alarm fires", async () => {
    const runner = createFakeTenantRunner({ failOrders: false, savedOrders: [] });
    const alarmUser = makeCtx("org_alarm", "alarm_user_01", "Alarm Co");

    const added = await callTool(alarmUser, runner, "add_to_draft", {
      customerId: "cust_01",
      items: [{ productId: "prod_01", quantity: 2 }],
    });
    expect(added.isError).not.toBe(true);

    const stub = getUserStateStub(env as unknown as Env, alarmUser);
    const beforeStatus = await stub.getStatus();
    expect(beforeStatus.hasDraft).toBe(true);
    expect(beforeStatus.alarmAt).not.toBeNull();
    expect(beforeStatus.alarmAt! - Date.now()).toBeGreaterThan(23 * 60 * 60 * 1000);

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const afterStatus = await stub.getStatus();
    expect(afterStatus.hasDraft).toBe(false);
    expect(afterStatus.lastAlarmClearedAt).not.toBeNull();

    const afterView = await callTool(alarmUser, runner, "view_draft");
    expect(afterView.structuredContent?.hasDraft).toBe(false);
  });
});
