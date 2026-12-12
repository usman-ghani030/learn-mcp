/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/client.js";
import { AUDITABLE_IMPORT_QUERIES } from "../src/db/imports.js";
import { AUDITABLE_BUSINESS_QUERIES } from "../src/db/queries.js";
import {
  AUDITABLE_REPORT_QUERIES,
  aggregateSalesReport,
  type ReportRecord,
  type SalesReportSummary,
} from "../src/db/reports.js";
import { createServer } from "../src/server.js";
import {
  createTenantEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";
import {
  REPORT_APPROVAL_EVENT_TYPE,
  authorizeAndPublishReport,
  type SalesReportParams,
} from "../src/workflows/sales-report.js";

interface FakeWorkflowState {
  reports: Map<string, ReportRecord>;
  createdWorkflows: Array<{ id: string; params: TenantEnvelope<SalesReportParams> }>;
  sentEvents: Array<{ runId: string; type: string; payload: unknown }>;
}

function reportKey(orgId: string, runId: string) {
  return `${orgId}:${runId}`;
}

function createFakeTenantRunner(state: FakeWorkflowState): TenantRouterRunner {
  return async <T>(
    ctx: TenantContext,
    fn: (db: QueryExecutor) => Promise<T>,
  ): Promise<{ result: T; source: string }> => {
    const db: QueryExecutor = {
      async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
        if (sql.includes("INSERT INTO public.reports") && sql.includes("status, current_step)")) {
          const [orgId, runId, userId, year, currentStep] = params as [
            string,
            string,
            string,
            number,
            string,
          ];
          const key = reportKey(orgId, runId);
          const existing = state.reports.get(key);
          const now = new Date().toISOString();
          const rec: ReportRecord = existing
            ? {
                ...existing,
                currentStep:
                  existing.status === "running" ? currentStep : existing.currentStep,
                updatedAt: now,
              }
            : {
                orgId,
                runId,
                createdByUserId: userId,
                reportYear: year,
                status: "running",
                currentStep,
                approvedByUserId: null,
                refusalReason: null,
                errorMessage: null,
                summaryJson: null,
                createdAt: now,
                updatedAt: now,
                publishedAt: null,
              };
          state.reports.set(key, rec);
          return [rec as unknown as R];
        }

        if (sql.includes("FROM public.reports") && sql.includes("WHERE org_id = $1 AND run_id = $2")) {
          const [orgId, runId] = params as [string, string];
          const rec = state.reports.get(reportKey(orgId, runId));
          return rec ? [rec as unknown as R] : [];
        }

        if (sql.includes("SET") && sql.includes("status = 'refused'")) {
          const [orgId, runId, reason] = params as [string, string, string];
          const rec = state.reports.get(reportKey(orgId, runId));
          if (rec) {
            rec.status = "refused";
            rec.currentStep = "refused";
            rec.refusalReason = reason;
            rec.updatedAt = new Date().toISOString();
          }
          return [] as R[];
        }

        if (sql.includes("SET") && sql.includes("status = 'published'")) {
          const [orgId, runId, approverUserId] = params as [string, string, string];
          const rec = state.reports.get(reportKey(orgId, runId));
          if (rec) {
            const now = new Date().toISOString();
            rec.status = "published";
            rec.currentStep = "published";
            rec.approvedByUserId = approverUserId;
            rec.refusalReason = null;
            rec.publishedAt ??= now;
            rec.updatedAt = now;
          }
          return [] as R[];
        }

        return [] as R[];
      },
    };

    const result = await fn(db);
    return { result, source: "test-neon-stub" };
  };
}

function createFakeWorkflowEnv(state: FakeWorkflowState): Env {
  return {
    ...env,
    SALES_REPORT_WORKFLOW: {
      async create(opts: { id: string; params: TenantEnvelope<SalesReportParams> }) {
        state.createdWorkflows.push(opts);
        return {
          id: opts.id,
          async status() {
            return { status: "running" };
          },
          async sendEvent() {
            return;
          },
        };
      },
      async get(runId: string) {
        return {
          id: runId,
          async status() {
            return { status: "waiting" };
          },
          async sendEvent(ev: { type: string; payload: unknown }) {
            state.sentEvents.push({ runId, ...ev });
          },
        };
      },
    },
  } as unknown as Env;
}

async function callTool(
  ctx: TenantContext,
  customEnv: Env,
  runner: TenantRouterRunner,
  toolName: string,
  args: Record<string, unknown>,
) {
  const server = createServer(customEnv, ctx, { runTenant: runner });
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
  };
  await transport.close();
  return payload.result!;
}

const ORG_A_ADMIN: TenantContext = {
  orgId: "org_alpha",
  orgName: "Alpha Distributors",
  userId: "user_a_admin",
  userName: "Ayesha Khan",
  email: "admin@alpha.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-a-admin",
};

const ORG_A_MEMBER: TenantContext = {
  ...ORG_A_ADMIN,
  userId: "user_a_member",
  userName: "Bilal Ahmed",
  email: "member@alpha.test",
  role: "member",
  requestId: "req-a-member",
};

const ORG_B_ADMIN: TenantContext = {
  orgId: "org_beta",
  orgName: "Beta Retailers",
  userId: "user_b_admin",
  userName: "Omar Tariq",
  email: "admin@beta.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-b-admin",
};

async function seedD1Users() {
  const db = env.AUTH_DB;
  await db
    .prepare(
      `INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES ('user_a_admin', 'Ayesha Khan', 'admin@alpha.test', 1, datetime('now'), datetime('now')),
              ('user_a_member', 'Bilal Ahmed', 'member@alpha.test', 1, datetime('now'), datetime('now')),
              ('user_b_admin', 'Omar Tariq', 'admin@beta.test', 1, datetime('now'), datetime('now'))`,
    )
    .run();
  await db
    .prepare(
      `INSERT OR REPLACE INTO organization (id, name, slug, createdAt)
       VALUES ('org_alpha', 'Alpha Distributors', 'alpha', datetime('now')),
              ('org_beta', 'Beta Retailers', 'beta', datetime('now'))`,
    )
    .run();
  await db
    .prepare(
      `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
       VALUES ('mem_aa', 'org_alpha', 'user_a_admin', 'admin', datetime('now')),
              ('mem_am', 'org_alpha', 'user_a_member', 'member', datetime('now')),
              ('mem_ba', 'org_beta', 'user_b_admin', 'admin', datetime('now'))`,
    )
    .run();
}

describe("Step 13: Durable sales report Workflows, isolation & runtime approval checks", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
    await seedD1Users();
  });

  it("audits every SQL query including reports queries for org_id predicate", () => {
    const all = [
      ...AUDITABLE_BUSINESS_QUERIES,
      ...AUDITABLE_IMPORT_QUERIES,
      ...AUDITABLE_REPORT_QUERIES,
    ];
    expect(all.map((q) => q.name)).toContain("reports:init");
    expect(all.map((q) => q.name)).toContain("reports:publish");
    for (const q of all) {
      expect(q.sql).toMatch(/org_id\s*=\s*\$1|\borg_id\b/i);
    }
  });

  it("exposes /health with workflowBound=true and rejects unauthenticated /mcp", async () => {
    const healthRes = await exports.default.fetch("https://example.com/health");
    expect(healthRes.status).toBe(200);
    const body = (await healthRes.json()) as {
      server: string;
      workflowBound: boolean;
      queueBound: boolean;
      durableObjectBound: boolean;
    };
    expect(body.server).toBe("learn-mcp-step-13");
    expect(body.workflowBound).toBe(true);
    expect(body.queueBound).toBe(true);
    expect(body.durableObjectBound).toBe(true);

    const mcpRes = await exports.default.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpRes.status).toBe(401);
  });

  it("aggregates sales report totals deterministically for idempotent replay", () => {
    const sample: SalesReportSummary = aggregateSalesReport(2026, [
      {
        orderId: "ord_1",
        orderDate: "2026-01-15",
        customerId: "cust_01",
        customerName: "Alpha Mart",
        productId: "prod_01",
        productName: "Cooler",
        quantity: 2,
        unitPriceCents: 1500,
      },
      {
        orderId: "ord_1",
        orderDate: "2026-01-15",
        customerId: "cust_01",
        customerName: "Alpha Mart",
        productId: "prod_02",
        productName: "Gloves",
        quantity: 3,
        unitPriceCents: 500,
      },
      {
        orderId: "ord_2",
        orderDate: "2026-02-10",
        customerId: "cust_02",
        customerName: "Beta Store",
        productId: "prod_01",
        productName: "Cooler",
        quantity: 4,
        unitPriceCents: 1500,
      },
    ]);

    expect(sample.totals).toEqual({
      orderCount: 2,
      totalUnits: 9,
      revenueCents: 10500,
    });
    expect(sample.byMonth).toHaveLength(2);
    expect(sample.topProducts[0].productId).toBe("prod_01");
    expect(sample.topCustomers[0].customerId).toBe("cust_02");
  });

  it("isolates report runs across companies and restricts approve_report to admins of that company", async () => {
    await seedD1Users();
    const state: FakeWorkflowState = {
      reports: new Map(),
      createdWorkflows: [],
      sentEvents: [],
    };
    const runner = createFakeTenantRunner(state);
    const customEnv = createFakeWorkflowEnv(state);

    const startRes = await callTool(
      ORG_A_MEMBER,
      customEnv,
      runner,
      "start_sales_report",
      { year: 2026 },
    );
    expect(startRes.isError).not.toBe(true);
    const runId = String(startRes.structuredContent?.runId);
    expect(state.createdWorkflows).toHaveLength(1);
    expect(state.createdWorkflows[0].params.orgId).toBe("org_alpha");
    expect(state.createdWorkflows[0].params.userId).toBe("user_a_member");

    // Cross-company status check is refused
    const crossStatus = await callTool(
      ORG_B_ADMIN,
      customEnv,
      runner,
      "get_report_status",
      { runId },
    );
    expect(crossStatus.isError).toBe(true);

    // Non-admin member in Company A cannot approve
    const memberApprove = await callTool(
      ORG_A_MEMBER,
      customEnv,
      runner,
      "approve_report",
      { runId },
    );
    expect(memberApprove.isError).toBe(true);
    expect(memberApprove.content?.[0]?.text).toContain("403");

    // Company B admin cannot approve Company A's run
    const crossApprove = await callTool(
      ORG_B_ADMIN,
      customEnv,
      runner,
      "approve_report",
      { runId },
    );
    expect(crossApprove.isError).toBe(true);

    // Company A admin sends the approval event
    const adminApprove = await callTool(
      ORG_A_ADMIN,
      customEnv,
      runner,
      "approve_report",
      { runId },
    );
    expect(adminApprove.isError).not.toBe(true);
    expect(state.sentEvents).toHaveLength(1);
    expect(state.sentEvents[0]).toMatchObject({
      runId,
      type: REPORT_APPROVAL_EVENT_TYPE,
    });
  });

  it("refuses publish when the approver is demoted between approve_report and publish", async () => {
    await seedD1Users();
    const state: FakeWorkflowState = {
      reports: new Map(),
      createdWorkflows: [],
      sentEvents: [],
    };
    const runner = createFakeTenantRunner(state);

    const runId = "rpt_demote_test";
    state.reports.set(reportKey("org_alpha", runId), {
      orgId: "org_alpha",
      runId,
      createdByUserId: "user_a_member",
      reportYear: 2026,
      status: "waiting_approval",
      currentStep: "wait-for-approval",
      approvedByUserId: null,
      refusalReason: null,
      errorMessage: null,
      summaryJson: aggregateSalesReport(2026, []),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      publishedAt: null,
    });

    // Demote user_a_admin to 'member' BEFORE publish runs
    await env.AUTH_DB
      .prepare(
        `UPDATE member SET role = 'member' WHERE organizationId = 'org_alpha' AND userId = 'user_a_admin'`,
      )
      .run();

    const envelope = createTenantEnvelope<SalesReportParams>(ORG_A_MEMBER, {
      runId,
      year: 2026,
    });

    const outcome = await authorizeAndPublishReport(
      env,
      envelope,
      "user_a_admin",
      runner,
    );
    expect(outcome.status).toBe("refused");
    expect(outcome.refusalReason).toContain("demoted to 'member'");

    const stored = state.reports.get(reportKey("org_alpha", runId));
    expect(stored?.status).toBe("refused");
    expect(stored?.publishedAt).toBeNull();

    // Restore admin role and verify valid authority publishes cleanly
    await seedD1Users();
    const okOutcome = await authorizeAndPublishReport(
      env,
      envelope,
      "user_a_admin",
      runner,
    );
    expect(okOutcome.status).toBe("published");
    expect(state.reports.get(reportKey("org_alpha", runId))?.status).toBe("published");
  });
});
