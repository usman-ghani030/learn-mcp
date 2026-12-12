/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import dashboardPrompts from "../evals/dashboard-prompts.json" with { type: "json" };
import { getUserStateStub } from "../src/durable-objects/user-state.js";
import { createServer } from "../src/server.js";
import type { TenantContext } from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";
import { MONTHLY_SALES_REVIEW_SKILL_MD } from "../src/skills/shared-assets.js";

const ORG_A: TenantContext = {
  orgId: "org_dash_alpha",
  orgName: "Dash Alpha",
  userId: "user_dash_a",
  userName: "Sana",
  email: "sana@alpha.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-dash-a",
};

const ORG_B: TenantContext = {
  orgId: "org_dash_beta",
  orgName: "Dash Beta",
  userId: "user_dash_b",
  userName: "Bilal",
  email: "bilal@beta.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-dash-b",
};

function createDashboardRunner(): TenantRouterRunner {
  return async <T>(ctx: TenantContext, fn: (db: { query: <R>(sql: string, params?: unknown[]) => Promise<R[]> }) => Promise<T>) => {
    const db = {
      async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
        expect(params[0]).toBe(ctx.orgId);
        if (sql.includes("COUNT(DISTINCT o.order_id)")) {
          return (
            ctx.orgId === "org_dash_alpha"
              ? [{ orderCount: 5, pendingCount: 2, totalUnits: 40, revenueCents: 25000 }]
              : [{ orderCount: 0, pendingCount: 0, totalUnits: 0, revenueCents: 0 }]
          ) as unknown as R[];
        }
        if (sql.includes("c.name AS \"customerName\"")) {
          return (
            ctx.orgId === "org_dash_alpha"
              ? [{ customerName: "<script>alert(1)</script> Karachi Mart" }]
              : []
          ) as unknown as R[];
        }
        if (sql.includes("FROM public.imports")) {
          return (
            ctx.orgId === "org_dash_alpha"
              ? [{ importId: "imp_99", status: "queued", rowsDone: 0, totalRows: 10 }]
              : []
          ) as unknown as R[];
        }
        if (sql.includes("FROM public.reports")) {
          return (
            ctx.orgId === "org_dash_alpha"
              ? [{ runId: "rpt_42", status: "completed", reportYear: 2026, progressPct: 100 }]
              : []
          ) as unknown as R[];
        }
        return [] as R[];
      },
    };
    const result = await fn(db);
    return { result, source: "dash-test-stub" };
  };
}

async function callMcp(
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
        clientId: "dash-test",
        scopes: ["sales:read", "sales:write"],
        extra: { tenantContext: ctx },
      },
    },
  );
  const json = await res.json();
  await transport.close();
  return json as { result?: Record<string, unknown> };
}

describe("Step 19 Intent-Driven Generative UI Dashboard", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
  });

  it("exposes all 5 composable widgets via /health, /widget-preview, and MCP resources/read", async () => {
    const healthRes = await exports.default.fetch(
      "https://learn-mcp-step-19.otc-usman.workers.dev/health",
    );
    const health = (await healthRes.json()) as {
      server: string;
      widgets: string[];
    };
    expect(health.server).toBe("learn-mcp-step-20");
    expect(health.widgets).toContain("ui://stockroom/kpi-card.html");
    expect(health.widgets).toContain("ui://stockroom/plan-status.html");
    expect(health.widgets).toHaveLength(6);

    const kpiPreview = await exports.default.fetch(
      "https://learn-mcp-step-19.otc-usman.workers.dev/widget-preview/kpi-card",
    );
    expect(kpiPreview.status).toBe(200);
    expect(await kpiPreview.text()).toMatch(/<!doctype html>/i);

    const runner = createDashboardRunner();
    const res = await callMcp(ORG_A, runner, "resources/read", {
      uri: "ui://stockroom/kpi-card.html",
    });
    const contents = (res.result?.contents ?? []) as Array<{ text?: string }>;
    expect(contents[0]?.text).toMatch(/<!doctype html>/i);
  });

  it("composes Neon KPIs, DO draft, Queue imports, and Workflow reports strictly scoped per tenant", async () => {
    const runner = createDashboardRunner();
    const stubA = getUserStateStub(env, ORG_A);
    await stubA.addToDraft({
      customerId: "cust_01",
      items: [{ productId: "prod_01", quantity: 3 }],
    });

    const dashA = await callMcp(ORG_A, runner, "tools/call", {
      name: "get_dashboard_overview",
      arguments: { periodLabel: "Q4 2026" },
    });
    const payloadA = dashA.result?.structuredContent as {
      orgId: string;
      kpis: { orderCount: number; pendingCount: number; revenueCents: number; avgOrderCents: number; topCustomerName: string | null };
      workspace: { draftItemCount: number; recentImports: unknown[]; recentReports: unknown[] };
    };
    expect(payloadA.orgId).toBe("org_dash_alpha");
    expect(payloadA.kpis.orderCount).toBe(5);
    expect(payloadA.kpis.pendingCount).toBe(2);
    expect(payloadA.kpis.revenueCents).toBe(25000);
    expect(payloadA.kpis.avgOrderCents).toBe(5000);
    expect(payloadA.kpis.topCustomerName).toBe("<script>alert(1)</script> Karachi Mart");
    expect(payloadA.workspace.draftItemCount).toBe(1);
    expect(payloadA.workspace.recentImports).toHaveLength(1);
    expect(payloadA.workspace.recentReports).toHaveLength(1);

    // Company B sees zero KPIs, zero draft lines, zero imports, and zero reports
    const dashB = await callMcp(ORG_B, runner, "tools/call", {
      name: "get_dashboard_overview",
      arguments: {},
    });
    const payloadB = dashB.result?.structuredContent as typeof payloadA;
    expect(payloadB.orgId).toBe("org_dash_beta");
    expect(payloadB.kpis.orderCount).toBe(0);
    expect(payloadB.workspace.draftItemCount).toBe(0);
    expect(payloadB.workspace.recentImports).toHaveLength(0);
    expect(payloadB.workspace.recentReports).toHaveLength(0);
  });

  it("verifies all 20 dashboard eval prompts map to registered tools, valid widgets, and skill documentation", async () => {
    expect(dashboardPrompts).toHaveLength(20);
    const runner = createDashboardRunner();
    const listed = await callMcp(ORG_A, runner, "tools/list", {});
    const toolNames = new Set(
      ((listed.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name),
    );
    const validWidgets = new Set([
      "kpi-card",
      "orders-table",
      "sales-chart",
      "order-form",
      "task-status",
      null,
    ]);

    for (const entry of dashboardPrompts) {
      expect(toolNames.has(entry.expectedTool)).toBe(true);
      expect(validWidgets.has(entry.expectedWidget)).toBe(true);
    }

    expect(MONTHLY_SALES_REVIEW_SKILL_MD).toContain("get_dashboard_overview");
    expect(MONTHLY_SALES_REVIEW_SKILL_MD).toContain("kpi-card.html");
  });
});
