/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import prompts from "../evals/prompts.json" with { type: "json" };
import { aggregateSalesReport } from "../src/db/reports.js";
import { getUserStateStub } from "../src/durable-objects/user-state.js";
import { withSpan } from "../src/observability/telemetry.js";
import { createServer } from "../src/server.js";
import type { TenantContext } from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";

const ORG_A: TenantContext = {
  orgId: "org_unit_a",
  orgName: "Unit Alpha",
  userId: "user_unit_a",
  userName: "Tariq",
  email: "tariq@alpha.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-unit-a",
};

const noopRunner: TenantRouterRunner = async (_ctx, fn) => {
  const result = await fn({ async query() { return []; } });
  return { result, source: "unit-stub" };
};

describe("Step 18 Unit Tests (Workers Runtime Bindings + Eval Schema)", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
  });

  it("tests KV namespace and UserState Durable Object draft + alarm lifecycle in Workers runtime", async () => {
    await env.TENANT_SETTINGS.put("unit:org_unit_a:probe", "ok");
    expect(await env.TENANT_SETTINGS.get("unit:org_unit_a:probe")).toBe("ok");

    const stub = getUserStateStub(env, ORG_A);
    const added = await stub.addToDraft({
      customerId: "cust_01",
      items: [{ productId: "prod_01", quantity: 4 }],
    });
    expect(added.draft.items[0]?.quantity).toBe(4);
    expect(Date.parse(added.alarmScheduledAt)).toBeGreaterThan(Date.now());
    await stub.clearDraft();
    expect(await stub.getDraft()).toBeNull();
  });

  it("emits structured JSON telemetry spans on success and error", async () => {
    const records: Array<{ spanName: string; outcome: string; errorType?: string }> = [];
    await withSpan(
      "db.tenant_tx",
      "db",
      { orgId: ORG_A.orgId, userId: ORG_A.userId, traceId: "trace-1" },
      async () => "done",
      (r) => records.push(r),
    );
    expect(records[0]?.outcome).toBe("ok");
    expect(records[0]?.spanName).toBe("db.tenant_tx");

    await expect(
      withSpan(
        "queue.events_publish",
        "queue",
        { orgId: ORG_A.orgId, userId: ORG_A.userId, traceId: "trace-2" },
        async () => {
          throw new TypeError("Simulated queue fault");
        },
        (r) => records.push(r),
      ),
    ).rejects.toThrow(/Simulated queue fault/);
    expect(records[1]?.outcome).toBe("error");
    expect(records[1]?.errorType).toBe("TypeError");
  });

  it("aggregates sales reports deterministically", () => {
    const summary = aggregateSalesReport(2026, [
      {
        orderId: "o1",
        orderDate: "2026-02-10",
        customerId: "c1",
        customerName: "Cust",
        productId: "p1",
        productName: "Prod",
        quantity: 2,
        unitPriceCents: 1500,
      },
    ]);
    expect(summary.totals.revenueCents).toBe(3000);
    expect(summary.byMonth[0]?.month).toBe("2026-02");
  });

  it("verifies evals/prompts.json contains 30 prompts mapping to real registered tools", async () => {
    expect(prompts).toHaveLength(30);
    const server = createServer(env, ORG_A, { runTenant: noopRunner });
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
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    );
    const payload = (await res.json()) as {
      result?: { tools?: Array<{ name: string }> };
    };
    await transport.close();

    const registered = new Set((payload.result?.tools ?? []).map((t) => t.name));
    for (const entry of prompts) {
      expect(registered.has(entry.expectedTool)).toBe(true);
    }
  });
});
