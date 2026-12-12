/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/client.js";
import {
  setTelemetryTestSink,
  type StructuredTelemetryRecord,
} from "../src/observability/telemetry.js";
import { createServer } from "../src/server.js";
import type { TenantContext } from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";

const ORG_A_USER: TenantContext = {
  orgId: "org_int_alpha",
  orgName: "Alpha Int",
  userId: "user_int_a",
  userName: "Ayesha",
  email: "ayesha@alpha.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-int-a",
};

const ORG_B_USER: TenantContext = {
  orgId: "org_int_beta",
  orgName: "Beta Int",
  userId: "user_int_b",
  userName: "Omar",
  email: "omar@beta.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-int-b",
};

function createIsolationRunner(): TenantRouterRunner {
  const ordersByOrg = new Map<string, Array<Record<string, unknown>>>([
    [
      "org_int_alpha",
      [
        {
          orderId: "ord_alpha_1",
          orderDate: "2026-12-01",
          status: "confirmed",
          customerId: "cust_a1",
          customerName: "Alpha Store",
          lineCount: 1,
          totalUnits: 3,
          totalCents: 9000,
        },
      ],
    ],
    ["org_int_beta", []],
  ]);

  return async <T>(
    ctx: TenantContext,
    fn: (db: QueryExecutor) => Promise<T>,
  ): Promise<{ result: T; source: string }> => {
    const db: QueryExecutor = {
      async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
        if (sql.includes("FROM public.orders o") && sql.includes("GROUP BY o.order_id")) {
          const [orgId] = params as [string];
          expect(orgId).toBe(ctx.orgId);
          return (ordersByOrg.get(orgId) ?? []) as unknown as R[];
        }
        return [] as R[];
      },
    };
    const result = await fn(db);
    return { result, source: "integration-stub" };
  };
}

async function mcpRequest(
  ctx: TenantContext,
  runner: TenantRouterRunner,
  method: string,
  params: Record<string, unknown> = {},
) {
  const server = createServer(env, ctx, { runTenant: runner });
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
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {
      authInfo: {
        token: "",
        clientId: "test-client",
        scopes: ["sales:read", "sales:write"],
        extra: { tenantContext: ctx },
      },
    },
  );
  const body = await res.json();
  await transport.close();
  return body as { result?: Record<string, unknown> };
}

describe("Step 18 Integration Tests (MCP protocol + Isolation + Observability)", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
  });

  afterEach(() => {
    setTelemetryTestSink(undefined);
  });

  it("isolates list_orders & draft state across signed-in companies and records structured telemetry", async () => {
    const logs: StructuredTelemetryRecord[] = [];
    setTelemetryTestSink((rec) => logs.push(rec));
    const runner = createIsolationRunner();

    // User A creates a draft + reads orders -> User B must see 0 drafts and 0 orders
    await mcpRequest(ORG_A_USER, runner, "tools/call", {
      name: "add_to_draft",
      arguments: {
        customerId: "cust_a1",
        items: [{ productId: "prod_01", quantity: 2 }],
      },
    });
    const ordersA = await mcpRequest(ORG_A_USER, runner, "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    expect(
      ((ordersA.result?.structuredContent as { orders: unknown[] })?.orders ?? []).length,
    ).toBe(1);

    const draftB = await mcpRequest(ORG_B_USER, runner, "tools/call", {
      name: "view_draft",
      arguments: {},
    });
    expect(
      (draftB.result?.structuredContent as { draft: unknown })?.draft,
    ).toBeNull();

    const ordersB = await mcpRequest(ORG_B_USER, runner, "tools/call", {
      name: "list_orders",
      arguments: {},
    });
    expect(
      ((ordersB.result?.structuredContent as { orders: unknown[] })?.orders ?? []).length,
    ).toBe(0);

    // Structured JSON telemetry emitted for tools + DB spans without secrets
    expect(logs.some((l) => l.kind === "tool" && l.tool === "list_orders")).toBe(
      true,
    );
    expect(logs.some((l) => l.kind === "db" && l.spanName === "db.tenant_tx")).toBe(
      true,
    );
  });

  it("serves MCP App widget HTML resources via resources/read", async () => {
    const runner = createIsolationRunner();
    const res = await mcpRequest(ORG_A_USER, runner, "resources/read", {
      uri: "ui://stockroom/orders-table.html",
    });
    const contents = (res.result?.contents ?? []) as Array<{ text?: string }>;
    expect(contents[0]?.text).toMatch(/<!doctype html>/i);
  });
});
