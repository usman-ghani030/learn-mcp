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
  COMPLETE_REPORT_SQL,
  SAVE_REPORT_DRAFT_SQL,
  UPDATE_REPORT_PROGRESS_SQL,
  aggregateSalesReport,
  type ReportRecord,
  type SalesReportSummary,
} from "../src/db/reports.js";
import { TASK_STATUS_URI } from "../src/resources/ui.js";
import { createServer } from "../src/server.js";
import {
  createTenantEnvelope,
  type TenantContext,
  type TenantEnvelope,
} from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";
import {
  LARGE_REPORT_CONFIRM_EVENT_TYPE,
  REPORT_APPROVAL_EVENT_TYPE,
  authorizeAndPublishReport,
  authorizeTaskInputResponse,
  type SalesReportParams,
} from "../src/workflows/sales-report.js";

interface FakeTaskState {
  reports: Map<string, ReportRecord>;
  engineStatuses: Map<string, string>;
  createdWorkflows: Array<{ id: string; params: TenantEnvelope<SalesReportParams> }>;
  sentEvents: Array<{ runId: string; type: string; payload: unknown }>;
  terminatedRunIds: string[];
}

function reportKey(orgId: string, runId: string) {
  return `${orgId}:${runId}`;
}

function createFakeTenantRunner(state: FakeTaskState): TenantRouterRunner {
  return async <T>(
    _ctx: TenantContext,
    fn: (db: QueryExecutor) => Promise<T>,
  ): Promise<{ result: T; source: string }> => {
    const db: QueryExecutor = {
      async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
        if (
          sql.includes("INSERT INTO public.reports") &&
          sql.includes("'running'") &&
          sql.includes("progress_pct, status, current_step")
        ) {
          const [orgId, runId, userId, year, months, progressPct, currentStep] =
            params as [
              string,
              string,
              string,
              number,
              number,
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
                  existing.status === "running"
                    ? currentStep
                    : existing.currentStep,
                progressPct: Math.max(existing.progressPct, progressPct),
                updatedAt: now,
              }
            : {
                orgId,
                runId,
                createdByUserId: userId,
                reportYear: year,
                months,
                progressPct,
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

        if (
          sql.includes("FROM public.reports") &&
          sql.includes("WHERE org_id = $1 AND run_id = $2")
        ) {
          const [orgId, runId] = params as [string, string];
          const rec = state.reports.get(reportKey(orgId, runId));
          return rec ? [rec as unknown as R] : [];
        }

        if (
          sql.includes("FROM public.reports") &&
          sql.includes("WHERE org_id = $1") &&
          sql.includes("ORDER BY created_at DESC")
        ) {
          const [orgId, limit = 25] = params as [string, number];
          const rows = Array.from(state.reports.values())
            .filter((r) => r.orgId === orgId)
            .slice(0, limit);
          return rows as unknown as R[];
        }

        if (
          sql.includes("UPDATE public.reports") &&
          sql.includes("progress_pct = $5")
        ) {
          const [orgId, runId, status, currentStep, progressPct] = params as [
            string,
            string,
            ReportRecord["status"],
            string,
            number,
          ];
          const rec = state.reports.get(reportKey(orgId, runId));
          if (
            rec &&
            !["cancelled", "published", "refused", "completed"].includes(
              rec.status,
            )
          ) {
            rec.status = status;
            rec.currentStep = currentStep;
            rec.progressPct = progressPct;
            rec.updatedAt = new Date().toISOString();
          }
          return [] as R[];
        }

        if (
          sql.includes("INSERT INTO public.reports") &&
          sql.includes("'completed', 'completed'")
        ) {
          const [orgId, runId, userId, year, months, summaryRaw] = params as [
            string,
            string,
            string,
            number,
            number,
            string,
          ];
          const key = reportKey(orgId, runId);
          const existing = state.reports.get(key);
          const now = new Date().toISOString();
          const summary =
            typeof summaryRaw === "string"
              ? (JSON.parse(summaryRaw) as SalesReportSummary)
              : (summaryRaw as SalesReportSummary);
          const rec: ReportRecord = existing
            ? {
                ...existing,
                status: ["cancelled", "refused"].includes(existing.status)
                  ? existing.status
                  : "completed",
                currentStep: ["cancelled", "refused"].includes(existing.status)
                  ? existing.currentStep
                  : "completed",
                progressPct: ["cancelled", "refused"].includes(existing.status)
                  ? existing.progressPct
                  : 100,
                summaryJson: summary,
                publishedAt: existing.publishedAt ?? now,
                updatedAt: now,
              }
            : {
                orgId,
                runId,
                createdByUserId: userId,
                reportYear: year,
                months,
                progressPct: 100,
                status: "completed",
                currentStep: "completed",
                approvedByUserId: null,
                refusalReason: null,
                errorMessage: null,
                summaryJson: summary,
                createdAt: now,
                updatedAt: now,
                publishedAt: now,
              };
          state.reports.set(key, rec);
          return [] as R[];
        }

        if (
          sql.includes("INSERT INTO public.reports") &&
          sql.includes("'waiting_approval'")
        ) {
          const [orgId, runId, userId, year, months, summaryRaw] = params as [
            string,
            string,
            string,
            number,
            number,
            string,
          ];
          const key = reportKey(orgId, runId);
          const existing = state.reports.get(key);
          const now = new Date().toISOString();
          const summary =
            typeof summaryRaw === "string"
              ? (JSON.parse(summaryRaw) as SalesReportSummary)
              : (summaryRaw as SalesReportSummary);
          const rec: ReportRecord = existing
            ? {
                ...existing,
                status: ["published", "refused", "cancelled"].includes(
                  existing.status,
                )
                  ? existing.status
                  : "waiting_approval",
                currentStep: ["published", "refused", "cancelled"].includes(
                  existing.status,
                )
                  ? existing.currentStep
                  : "wait-for-approval",
                progressPct: ["published", "refused", "cancelled"].includes(
                  existing.status,
                )
                  ? existing.progressPct
                  : 90,
                summaryJson: summary,
                updatedAt: now,
              }
            : {
                orgId,
                runId,
                createdByUserId: userId,
                reportYear: year,
                months,
                progressPct: 90,
                status: "waiting_approval",
                currentStep: "wait-for-approval",
                approvedByUserId: null,
                refusalReason: null,
                errorMessage: null,
                summaryJson: summary,
                createdAt: now,
                updatedAt: now,
                publishedAt: null,
              };
          state.reports.set(key, rec);
          return [] as R[];
        }

        if (
          sql.includes("UPDATE public.reports") &&
          sql.includes("status = 'cancelled'")
        ) {
          const [orgId, runId, reason] = params as [string, string, string];
          const rec = state.reports.get(reportKey(orgId, runId));
          if (rec && !["published", "completed"].includes(rec.status)) {
            rec.status = "cancelled";
            rec.currentStep = "cancelled";
            rec.refusalReason = reason;
            rec.updatedAt = new Date().toISOString();
            return [rec as unknown as R];
          }
          return [] as R[];
        }

        if (
          sql.includes("UPDATE public.reports") &&
          sql.includes("status = 'refused'")
        ) {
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

        if (
          sql.includes("UPDATE public.reports") &&
          sql.includes("status = 'published'")
        ) {
          const [orgId, runId, approverUserId] = params as [
            string,
            string,
            string,
          ];
          const rec = state.reports.get(reportKey(orgId, runId));
          if (rec) {
            const now = new Date().toISOString();
            rec.status = "published";
            rec.currentStep = "published";
            rec.progressPct = 100;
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

function createFakeWorkflowEnv(state: FakeTaskState): Env {
  return {
    ...env,
    SALES_REPORT_WORKFLOW: {
      async create(opts: { id: string; params: TenantEnvelope<SalesReportParams> }) {
        state.createdWorkflows.push(opts);
        const engineState =
          (opts.params.payload.months ?? 12) > 12 ? "waiting" : "running";
        state.engineStatuses.set(opts.id, engineState);
        return {
          id: opts.id,
          async status() {
            return { status: state.engineStatuses.get(opts.id) ?? "running" };
          },
          async sendEvent(ev: { type: string; payload: unknown }) {
            state.sentEvents.push({ runId: opts.id, ...ev });
          },
          async terminate() {
            state.terminatedRunIds.push(opts.id);
            state.engineStatuses.set(opts.id, "terminated");
          },
        };
      },
      async get(runId: string) {
        return {
          id: runId,
          async status() {
            return { status: state.engineStatuses.get(runId) ?? "running" };
          },
          async sendEvent(ev: { type: string; payload: unknown }) {
            state.sentEvents.push({ runId, ...ev });
          },
          async terminate() {
            state.terminatedRunIds.push(runId);
            state.engineStatuses.set(runId, "terminated");
          },
        };
      },
    },
  } as unknown as Env;
}

async function rpcCall<T = Record<string, unknown>>(
  ctx: TenantContext,
  customEnv: Env,
  runner: TenantRouterRunner,
  method: string,
  params?: Record<string, unknown>,
  protocolVersion?: string,
): Promise<{
  result?: T;
  error?: { code: number; message: string };
}> {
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
        ...(protocolVersion ? { "MCP-Protocol-Version": protocolVersion } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        ...(params ? { params } : {}),
      }),
    }),
  );

  const payload = (await res.json()) as {
    result?: T;
    error?: { code: number; message: string };
  };
  await transport.close();
  return payload;
}

async function callTool(
  ctx: TenantContext,
  customEnv: Env,
  runner: TenantRouterRunner,
  toolName: string,
  args: Record<string, unknown>,
) {
  const payload = await rpcCall<{
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: Array<{ type: string; text: string }>;
    _meta?: Record<string, unknown>;
  }>(ctx, customEnv, runner, "tools/call", {
    name: toolName,
    arguments: args,
  });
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

describe("Step 14: MCP Tasks protocol, TaskStatus widget, Workflows & authority checks", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
    await seedD1Users();
  });

  it("audits every SQL query including report task queries for org_id predicate", () => {
    const all = [
      ...AUDITABLE_BUSINESS_QUERIES,
      ...AUDITABLE_IMPORT_QUERIES,
      ...AUDITABLE_REPORT_QUERIES,
    ];
    expect(all.map((q) => q.name)).toContain("reports:read_span_orders_page");
    expect(all.map((q) => q.name)).toContain("reports:update_progress");
    expect(all.map((q) => q.name)).toContain("reports:complete");
    expect(all.map((q) => q.name)).toContain("reports:cancel");
    expect(all.map((q) => q.name)).toContain("reports:list");
    for (const q of all) {
      expect(q.sql).toMatch(/org_id\s*=\s*\$1|\borg_id\b/i);
    }
  });

  it("exposes Step 14 /health metadata and rejects unauthenticated /mcp", async () => {
    const healthRes = await exports.default.fetch("https://example.com/health");
    expect(healthRes.status).toBe(200);
    const body = (await healthRes.json()) as {
      server: string;
      tasksExtension: boolean;
      workflowBound: boolean;
      widgets: string[];
    };
    expect(body.server).toBe("learn-mcp-step-17");
    expect(body.tasksExtension).toBe(true);
    expect(body.workflowBound).toBe(true);
    expect(body.widgets).toContain(TASK_STATUS_URI);

    const mcpRes = await exports.default.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpRes.status).toBe(401);
  });

  it("advertises MCP Tasks capabilities and registers TaskStatus UI on tools/list", async () => {
    const state: FakeTaskState = {
      reports: new Map(),
      engineStatuses: new Map(),
      createdWorkflows: [],
      sentEvents: [],
      terminatedRunIds: [],
    };
    const runner = createFakeTenantRunner(state);
    const fakeEnv = createFakeWorkflowEnv(state);

    const init = await rpcCall<{
      capabilities?: {
        tasks?: {
          list?: Record<string, unknown>;
          cancel?: Record<string, unknown>;
        };
      };
    }>(ORG_A_ADMIN, fakeEnv, runner, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "vitest-client", version: "1.0.0" },
    });
    expect(init.result?.capabilities?.tasks).toBeTruthy();

    const list = await rpcCall<{
      tools?: Array<{
        name: string;
        execution?: { taskSupport?: string };
        _meta?: { ui?: { resourceUri?: string }; tasks?: { taskSupport?: string } };
      }>;
    }>(ORG_A_ADMIN, fakeEnv, runner, "tools/list", undefined, "2025-11-25");
    const genTool = list.result?.tools?.find(
      (t) => t.name === "generate_sales_report",
    );
    expect(genTool?.execution?.taskSupport).toBe("optional");
    expect(genTool?._meta?.ui?.resourceUri).toBe(TASK_STATUS_URI);
    expect(genTool?._meta?.tasks?.taskSupport).toBe("optional");
  });

  it("starts a 12-month task, tracks progress via tasks/get, lists via tasks/list, and returns tasks/result", async () => {
    const state: FakeTaskState = {
      reports: new Map(),
      engineStatuses: new Map(),
      createdWorkflows: [],
      sentEvents: [],
      terminatedRunIds: [],
    };
    const runner = createFakeTenantRunner(state);
    const fakeEnv = createFakeWorkflowEnv(state);

    const startRes = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "generate_sales_report",
      { year: 2026, months: 12 },
    );
    expect(startRes.isError).not.toBe(true);
    const taskId = String(startRes.structuredContent?.taskId);
    expect(taskId.startsWith("rpt_")).toBe(true);
    expect(startRes.structuredContent?.taskStatus).toBe("working");

    // Simulate Workflow progress update to 55%
    await runner(ORG_A_ADMIN, (db) =>
      db.query(UPDATE_REPORT_PROGRESS_SQL, [
        "org_alpha",
        taskId,
        "running",
        "aggregate-report",
        55,
      ]),
    );

    const getWorking = await rpcCall<{
      taskId: string;
      status: string;
      _meta?: { progressPct?: number; currentStep?: string };
    }>(ORG_A_ADMIN, fakeEnv, runner, "tasks/get", { taskId });
    expect(getWorking.result?.status).toBe("working");
    expect(getWorking.result?._meta?.progressPct).toBe(55);

    const listRes = await rpcCall<{
      tasks: Array<{ taskId: string; status: string }>;
    }>(ORG_A_ADMIN, fakeEnv, runner, "tasks/list");
    expect(listRes.result?.tasks.some((t) => t.taskId === taskId)).toBe(true);

    // Asking for tasks/result before completion must return InvalidParams
    const earlyResult = await rpcCall(ORG_A_ADMIN, fakeEnv, runner, "tasks/result", {
      taskId,
    });
    expect(earlyResult.error?.message).toContain("not finished yet");

    // Simulate Workflow completing with summary
    const summary = aggregateSalesReport(2026, [
      {
        orderId: "ord_1",
        orderDate: "2026-04-02",
        customerId: "cust_1",
        customerName: "FreshMart",
        productId: "prod_1",
        productName: "Ice Pack",
        quantity: 3,
        unitPriceCents: 2000,
      },
    ]);
    await runner(ORG_A_ADMIN, (db) =>
      db.query(COMPLETE_REPORT_SQL, [
        "org_alpha",
        taskId,
        "user_a_admin",
        2026,
        12,
        JSON.stringify(summary),
      ]),
    );
    state.engineStatuses.set(taskId, "complete");

    const doneGet = await rpcCall<{ status: string }>(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "tasks/get",
      { taskId },
    );
    expect(doneGet.result?.status).toBe("completed");

    const finalResult = await rpcCall<{
      structuredContent?: { status: string; summary?: SalesReportSummary };
      content?: Array<{ type: string; text: string }>;
    }>(ORG_A_ADMIN, fakeEnv, runner, "tasks/result", { taskId });
    expect(finalResult.result?.structuredContent?.summary?.totals.revenueCents).toBe(
      6000,
    );
    expect(finalResult.result?.content?.[0]?.text).toContain("$60.00");
  });

  it("blocks cross-company access to tasks/get, tasks/result, tasks/cancel, and tasks/update identically to missing IDs", async () => {
    const state: FakeTaskState = {
      reports: new Map(),
      engineStatuses: new Map(),
      createdWorkflows: [],
      sentEvents: [],
      terminatedRunIds: [],
    };
    const runner = createFakeTenantRunner(state);
    const fakeEnv = createFakeWorkflowEnv(state);

    const startRes = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "generate_sales_report",
      { year: 2026, months: 6 },
    );
    const taskId = String(startRes.structuredContent?.taskId);

    for (const method of [
      "tasks/get",
      "tasks/result",
      "tasks/cancel",
      "tasks/update",
    ]) {
      const foreign = await rpcCall(ORG_B_ADMIN, fakeEnv, runner, method, {
        taskId,
        ...(method === "tasks/update" ? { confirmed: true } : {}),
      });
      const missing = await rpcCall(
        ORG_B_ADMIN,
        fakeEnv,
        runner,
        method,
        {
          taskId: "rpt_does_not_exist",
          ...(method === "tasks/update" ? { confirmed: true } : {}),
        },
      );
      expect(foreign.error?.message).toBe(`Task '${taskId}' not found.`);
      expect(missing.error?.message).toBe(
        "Task 'rpt_does_not_exist' not found.",
      );
    }

    expect(state.terminatedRunIds).toHaveLength(0);
    expect(state.sentEvents).toHaveLength(0);
  });

  it("pauses >12-month reports in input_required, cancels on tasks/cancel, and cancels if user loses membership while waiting", async () => {
    await seedD1Users();
    const state: FakeTaskState = {
      reports: new Map(),
      engineStatuses: new Map(),
      createdWorkflows: [],
      sentEvents: [],
      terminatedRunIds: [],
    };
    const runner = createFakeTenantRunner(state);
    const fakeEnv = createFakeWorkflowEnv(state);

    // 1. User starts an 18-month task -> simulate Workflow entering input_required
    const start18 = await callTool(
      ORG_A_MEMBER,
      fakeEnv,
      runner,
      "generate_sales_report",
      { year: 2026, months: 18 },
    );
    const longTaskId = String(start18.structuredContent?.taskId);

    await runner(ORG_A_MEMBER, (db) =>
      db.query(UPDATE_REPORT_PROGRESS_SQL, [
        "org_alpha",
        longTaskId,
        "input_required",
        "wait-for-large-report-confirm",
        20,
      ]),
    );

    const paused = await rpcCall<{
      status: string;
      _meta?: { inputSchema?: Record<string, unknown> };
    }>(ORG_A_MEMBER, fakeEnv, runner, "tasks/get", { taskId: longTaskId });
    expect(paused.result?.status).toBe("input_required");
    expect(paused.result?._meta?.inputSchema).toBeTruthy();

    // Wrong user inside the same company cannot confirm someone else's input_required task
    const otherUserAttempt = await rpcCall(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "tasks/update",
      { taskId: longTaskId, confirmed: true },
    );
    expect(otherUserAttempt.error?.message).toContain(
      "caller does not match the task owner",
    );

    // Remove ORG_A_MEMBER from D1 organization BEFORE confirmation arrives
    await env.AUTH_DB.prepare(
      "DELETE FROM member WHERE organizationId = 'org_alpha' AND userId = 'user_a_member'",
    ).run();

    const afterRevoke = await rpcCall<{
      status: string;
      updateOutcome?: { status: string; reason: string };
    }>(ORG_A_MEMBER, fakeEnv, runner, "tasks/update", {
      taskId: longTaskId,
      confirmed: true,
    });
    expect(afterRevoke.result?.status).toBe("cancelled");
    expect(afterRevoke.result?.updateOutcome?.status).toBe("cancelled");
    expect(afterRevoke.result?.updateOutcome?.reason).toContain("was removed from");
    expect(state.terminatedRunIds).toContain(longTaskId);
    expect(state.sentEvents).toHaveLength(0);

    // Restore membership and verify valid tasks/update confirmation + tasks/cancel
    await seedD1Users();
    const start24 = await callTool(
      ORG_A_MEMBER,
      fakeEnv,
      runner,
      "generate_sales_report",
      { year: 2026, months: 24 },
    );
    const task24Id = String(start24.structuredContent?.taskId);
    await runner(ORG_A_MEMBER, (db) =>
      db.query(UPDATE_REPORT_PROGRESS_SQL, [
        "org_alpha",
        task24Id,
        "input_required",
        "wait-for-large-report-confirm",
        20,
      ]),
    );

    const confirmedRes = await rpcCall<{
      updateOutcome?: { status: string };
    }>(ORG_A_MEMBER, fakeEnv, runner, "tasks/update", {
      taskId: task24Id,
      confirmed: true,
    });
    expect(confirmedRes.result?.updateOutcome?.status).toBe("resumed");
    expect(state.sentEvents).toEqual([
      expect.objectContaining({
        runId: task24Id,
        type: LARGE_REPORT_CONFIRM_EVENT_TYPE,
        payload: expect.objectContaining({
          confirmed: true,
          responderUserId: "user_a_member",
        }),
      }),
    ]);

    const cancelRes = await rpcCall<{ status: string }>(
      ORG_A_MEMBER,
      fakeEnv,
      runner,
      "tasks/cancel",
      { taskId: task24Id },
    );
    expect(cancelRes.result?.status).toBe("cancelled");
    expect(state.terminatedRunIds).toContain(task24Id);

    // Re-verify pure helper for direct refusal
    const decline = await authorizeTaskInputResponse(
      fakeEnv,
      {
        orgId: "org_alpha",
        userId: "user_a_admin",
        requestId: "req-decline",
        payload: { runId: "rpt_decline", year: 2026, months: 18 },
      },
      ORG_A_ADMIN,
      false,
      runner,
    );
    expect(decline.status).toBe("cancelled");
  });

  it("preserves Step 13 fallback tools (start_sales_report + get_report_status + approve_report)", async () => {
    await seedD1Users();
    const state: FakeTaskState = {
      reports: new Map(),
      engineStatuses: new Map(),
      createdWorkflows: [],
      sentEvents: [],
      terminatedRunIds: [],
    };
    const runner = createFakeTenantRunner(state);
    const fakeEnv = createFakeWorkflowEnv(state);

    const started = await callTool(
      ORG_A_MEMBER,
      fakeEnv,
      runner,
      "start_sales_report",
      { year: 2026 },
    );
    const runId = String(started.structuredContent?.runId);

    const draftSummary = aggregateSalesReport(2026, [
      {
        orderId: "ord_10",
        orderDate: "2026-05-01",
        customerId: "cust_1",
        customerName: "FreshMart",
        productId: "prod_1",
        productName: "Ice Pack",
        quantity: 2,
        unitPriceCents: 1500,
      },
    ]);
    await runner(ORG_A_MEMBER, (db) =>
      db.query(SAVE_REPORT_DRAFT_SQL, [
        "org_alpha",
        runId,
        "user_a_member",
        2026,
        12,
        JSON.stringify(draftSummary),
      ]),
    );
    state.engineStatuses.set(runId, "waiting");

    const statusRes = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "get_report_status",
      { runId },
    );
    expect(statusRes.structuredContent?.status).toBe("waiting_approval");

    const approved = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "approve_report",
      { runId },
    );
    expect(approved.isError).not.toBe(true);
    expect(state.sentEvents.some((e) => e.type === REPORT_APPROVAL_EVENT_TYPE)).toBe(
      true,
    );

    const envelope = createTenantEnvelope<SalesReportParams>(ORG_A_MEMBER, {
      runId,
      year: 2026,
      requireApproval: true,
    });
    const pub = await authorizeAndPublishReport(
      fakeEnv,
      envelope,
      "user_a_admin",
      runner,
    );
    expect(pub.status).toBe("published");
  });
});
