/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/client.js";
import {
  AUDITABLE_EVENT_QUERIES,
  type EventOutboxRecord,
} from "../src/db/events.js";
import { AUDITABLE_IMPORT_QUERIES } from "../src/db/imports.js";
import { AUDITABLE_BUSINESS_QUERIES } from "../src/db/queries.js";
import {
  AUDITABLE_REPORT_QUERIES,
  type ReportRecord,
} from "../src/db/reports.js";
import type {
  OutboxQueueMessage,
  SalesThresholdReachedPayload,
  StockroomEventPayload,
} from "../src/events/types.js";
import {
  deliverWebhookSafely,
  validateWebhookUrl,
} from "../src/events/webhook.js";
import {
  EVENTS_QUEUE_NAME,
  handleEventsQueueBatch,
} from "../src/queues/events-consumer.js";
import { createServer } from "../src/server.js";
import {
  type TenantContext,
  type TenantEnvelope,
} from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";
import type { SalesReportParams } from "../src/workflows/sales-report.js";

interface FakeEventsState {
  outbox: EventOutboxRecord[];
  reports: Map<string, ReportRecord>;
  queuedMessages: Array<TenantEnvelope<OutboxQueueMessage>>;
  createdWorkflows: Array<{ id: string; params: TenantEnvelope<SalesReportParams> }>;
  monthlyThresholdByOrg: Map<string, number>;
  monthlyRevenueByOrg: Map<string, number>;
  failProductId?: string;
}

function createFakeTenantRunner(state: FakeEventsState): TenantRouterRunner {
  return async <T>(
    ctx: TenantContext,
    fn: (db: QueryExecutor) => Promise<T>,
  ): Promise<{ result: T; source: string }> => {
    // Capture snapshot for rollback simulation if fn throws inside transaction.
    const outboxSnapshot = state.outbox.map((e) => ({ ...e }));
    const revSnapshot = new Map(state.monthlyRevenueByOrg);

    const db: QueryExecutor = {
      async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
        if (sql.includes("FROM public.customers") && sql.includes("WHERE org_id = $1 AND customer_id = $2")) {
          const [orgId, customerId] = params as [string, string];
          if (orgId === "org_alpha" && customerId === "cust_01") {
            return [{ customerId: "cust_01", name: "FreshMart Co." }] as unknown as R[];
          }
          if (orgId === "org_beta" && customerId === "cust_b1") {
            return [{ customerId: "cust_b1", name: "Beta Grocer" }] as unknown as R[];
          }
          return [] as R[];
        }

        if (sql.includes("FROM public.products") && sql.includes("WHERE org_id = $1")) {
          const [orgId, productIds] = params as [string, string[]];
          if (state.failProductId && productIds.includes(state.failProductId)) {
            return [] as R[];
          }
          if (orgId === "org_alpha" && productIds.includes("prod_01")) {
            return [
              {
                productId: "prod_01",
                name: "Cold-Chain Gel Pack",
                catalogPriceCents: 6000,
                active: true,
              },
            ] as unknown as R[];
          }
          return [] as R[];
        }

        if (sql.includes("INSERT INTO public.orders")) {
          return [] as R[];
        }

        if (sql.includes("INSERT INTO public.order_items")) {
          const [orgId, , , quantity] = params as [string, string, number, number];
          const prev = state.monthlyRevenueByOrg.get(orgId) ?? 0;
          state.monthlyRevenueByOrg.set(orgId, prev + quantity * 6000);
          return [] as R[];
        }

        if (sql.includes("FROM public.tenant_settings")) {
          return [
            {
              currency: "USD",
              fiscalYearStartMonth: 1,
              highValueThresholdCents: 50000,
              updatedAt: null,
            },
          ] as unknown as R[];
        }

        if (sql.includes("FROM public.company_playbook")) {
          const [orgId] = params as [string];
          const target = state.monthlyThresholdByOrg.get(orgId) ?? 10000;
          return [
            {
              monthlyTargetCents: target,
              salesTargetsNote: "Grow sales",
              productTermsNote: "Standard terms",
              signOffStepsNote: "Finance sign-off",
              version: 1,
              updatedAt: null,
            },
          ] as unknown as R[];
        }

        if (sql.includes("INSERT INTO public.company_playbook")) {
          const [orgId, targetCents] = params as [string, number];
          state.monthlyThresholdByOrg.set(orgId, targetCents);
          return [
            {
              monthlyTargetCents: targetCents,
              salesTargetsNote: "Grow sales",
              productTermsNote: "Standard terms",
              signOffStepsNote: "Finance sign-off",
              version: 2,
              updatedAt: new Date().toISOString(),
            },
          ] as unknown as R[];
        }

        if (sql.includes("INSERT INTO public.event_outbox")) {
          const [orgId, eventId, eventType, userId, payloadRaw] = params as [
            string,
            string,
            EventOutboxRecord["eventType"],
            string,
            string,
          ];
          const rec: EventOutboxRecord = {
            orgId,
            eventId,
            eventType,
            createdByUserId: userId,
            payloadJson: JSON.parse(payloadRaw) as StockroomEventPayload,
            deliveryStatus: "pending",
            publishedToQueueAt: null,
            deliveredAt: null,
            lastError: null,
            createdAt: new Date().toISOString(),
          };
          state.outbox.unshift(rec);
          return [rec as unknown as R];
        }

        if (sql.includes("AS \"monthlyTotalCents\"")) {
          const [orgId] = params as [string];
          return [
            { monthlyTotalCents: state.monthlyRevenueByOrg.get(orgId) ?? 0 },
          ] as unknown as R[];
        }

        if (sql.includes("event_type = 'sales.threshold_reached'") && sql.includes("LIMIT 1")) {
          const [orgId, month, threshold] = params as [string, string, number];
          const match = state.outbox.find((e) => {
            if (e.orgId !== orgId || e.eventType !== "sales.threshold_reached") {
              return false;
            }
            const p = e.payloadJson as SalesThresholdReachedPayload;
            return p.month === month && p.thresholdCents === threshold;
          });
          return match ? ([{ eventId: match.eventId }] as unknown as R[]) : [];
        }

        if (sql.includes("UPDATE public.event_outbox") && sql.includes("delivery_status = 'queued'")) {
          const [orgId, eventId] = params as [string, string];
          const rec = state.outbox.find((e) => e.orgId === orgId && e.eventId === eventId);
          if (rec && (rec.deliveryStatus === "pending" || rec.deliveryStatus === "queued")) {
            rec.deliveryStatus = "queued";
            rec.publishedToQueueAt = new Date().toISOString();
          }
          return [] as R[];
        }

        if (sql.includes("UPDATE public.event_outbox") && sql.includes("delivery_status = 'delivered'")) {
          const [orgId, eventId] = params as [string, string];
          const rec = state.outbox.find((e) => e.orgId === orgId && e.eventId === eventId);
          if (rec && rec.deliveryStatus !== "dead_lettered") {
            rec.deliveryStatus = "delivered";
            rec.deliveredAt = new Date().toISOString();
          }
          return [] as R[];
        }

        if (sql.includes("FROM public.event_outbox") && sql.includes("WHERE org_id = $1 AND event_id = $2")) {
          const [orgId, eventId] = params as [string, string];
          const rec = state.outbox.find((e) => e.orgId === orgId && e.eventId === eventId);
          return rec ? [rec as unknown as R] : [];
        }

        if (sql.includes("FROM public.event_outbox") && sql.includes("ORDER BY created_at DESC")) {
          const [orgId, eventTypeFilter, limit = 20] = params as [
            string,
            string | null,
            number,
          ];
          const rows = state.outbox
            .filter(
              (e) =>
                e.orgId === orgId &&
                (eventTypeFilter === null || e.eventType === eventTypeFilter),
            )
            .slice(0, limit);
          return rows as unknown as R[];
        }

        if (sql.includes("INSERT INTO public.reports") && sql.includes("'running'")) {
          const [orgId, runId, userId, year, months, progressPct, currentStep] =
            params as [string, string, string, number, number, number, string];
          const rec: ReportRecord = {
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
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            publishedAt: null,
          };
          state.reports.set(`${orgId}:${runId}`, rec);
          return [rec as unknown as R];
        }

        return [] as R[];
      },
    };

    try {
      const result = await fn(db);
      return { result, source: "test-neon-stub" };
    } catch (err) {
      // Simulate SQL transaction rollback on error.
      state.outbox = outboxSnapshot;
      state.monthlyRevenueByOrg = revSnapshot;
      throw err;
    }
  };
}

function createFakeStep15Env(state: FakeEventsState): Env {
  return {
    ...env,
    EVENTS_QUEUE: {
      async send(message: TenantEnvelope<OutboxQueueMessage>) {
        state.queuedMessages.push(message);
      },
      async sendBatch() {
        return;
      },
    } as unknown as Queue,
    SALES_REPORT_WORKFLOW: {
      async create(opts: { id: string; params: TenantEnvelope<SalesReportParams> }) {
        state.createdWorkflows.push(opts);
        return {
          id: opts.id,
          async status() {
            return { status: "running" };
          },
        };
      },
    } as unknown as Workflow,
  } as unknown as Env;
}

async function rpcCall<T = Record<string, unknown>>(
  ctx: TenantContext,
  customEnv: Env,
  runner: TenantRouterRunner,
  method: string,
  params?: Record<string, unknown>,
): Promise<{ result?: T; error?: { code: number; message: string } }> {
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
              ('mem_ba', 'org_beta', 'user_b_admin', 'admin', datetime('now'))`,
    )
    .run();
}

describe("Step 15: MCP Events, Transactional Outbox, Queues, Durable Objects & Isolation", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
    await seedD1Users();
  });

  it("audits every SQL query including event outbox queries for org_id predicate", () => {
    const all = [
      ...AUDITABLE_BUSINESS_QUERIES,
      ...AUDITABLE_IMPORT_QUERIES,
      ...AUDITABLE_REPORT_QUERIES,
      ...AUDITABLE_EVENT_QUERIES,
    ];
    expect(all.map((q) => q.name)).toContain("events:insert_outbox");
    expect(all.map((q) => q.name)).toContain("events:list_recent");
    for (const q of all) {
      expect(q.sql).toMatch(/org_id\s*=\s*\$1|\borg_id\b/i);
    }
  });

  it("exposes Step 15 /health and initialize events capability", async () => {
    const healthRes = await exports.default.fetch("https://example.com/health");
    expect(healthRes.status).toBe(200);
    const body = (await healthRes.json()) as {
      server: string;
      eventsExtension: boolean;
      eventsQueueBound: boolean;
    };
    expect(body.server).toBe("learn-mcp-step-16");
    expect(body.eventsExtension).toBe(true);
    expect(body.eventsQueueBound).toBe(true);

    const state: FakeEventsState = {
      outbox: [],
      reports: new Map(),
      queuedMessages: [],
      createdWorkflows: [],
      monthlyThresholdByOrg: new Map(),
      monthlyRevenueByOrg: new Map(),
    };
    const runner = createFakeTenantRunner(state);
    const fakeEnv = createFakeStep15Env(state);

    const init = await rpcCall<{
      capabilities?: { events?: { deliveryModes?: string[] } };
    }>(ORG_A_ADMIN, fakeEnv, runner, "initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "vitest-client", version: "1.0.0" },
    });
    expect(init.result?.capabilities?.events?.deliveryModes).toEqual([
      "poll",
      "push",
      "webhook",
    ]);
  });

  it("blocks insecure/private webhook URLs and refuses redirects without following them", async () => {
    const blockedUrls = [
      "http://hooks.example.com/events",
      "https://localhost/events",
      "https://127.0.0.1/events",
      "https://10.1.2.3/events",
      "https://169.254.169.254/latest/meta-data",
      "https://192.168.1.10/events",
      "https://[::1]/events",
      "https://internal.service.local/events",
      "https://user:secret@hooks.example.com/events",
    ];
    for (const url of blockedUrls) {
      expect(() => validateWebhookUrl(url)).toThrow();
    }

    expect(
      validateWebhookUrl("https://hooks.example.com/stockroom").hostname,
    ).toBe("hooks.example.com");

    await expect(
      deliverWebhookSafely(
        "https://hooks.example.com/stockroom",
        "org_alpha",
        {
          eventId: "evt_redirect_test",
          eventType: "order.created",
          payload: {
            orderId: "ord_1",
            orderDate: "2026-12-11",
            customerName: "FreshMart Co.",
            totalUnits: 1,
            totalCents: 6000,
            currency: "USD",
          },
          occurredAt: new Date().toISOString(),
        },
        async (_input, init) => {
          expect(init?.redirect).toBe("manual");
          return new Response(null, {
            status: 302,
            headers: { Location: "https://127.0.0.1/internal" },
          });
        },
      ),
    ).rejects.toThrow(/refused redirect status 302/);
  });

  it("writes transactional outbox on create_order, rolls back on failure, deduplicates delivery, enforces threshold-once, and isolates companies", async () => {
    await seedD1Users();
    const state: FakeEventsState = {
      outbox: [],
      reports: new Map(),
      queuedMessages: [],
      createdWorkflows: [],
      monthlyThresholdByOrg: new Map([["org_alpha", 10000]]), // $100.00 threshold
      monthlyRevenueByOrg: new Map([["org_alpha", 0]]),
    };
    const runner = createFakeTenantRunner(state);
    const fakeEnv = createFakeStep15Env(state);

    // 1. Rolled-back order must NOT insert outbox rows or enqueue events
    state.failProductId = "prod_bad";
    const badOrder = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "create_order",
      {
        customerId: "cust_01",
        orderDate: "2026-12-11",
        items: [{ productId: "prod_bad", quantity: 1 }],
      },
    );
    expect(badOrder.isError).toBe(true);
    expect(state.outbox).toHaveLength(0);
    expect(state.queuedMessages).toHaveLength(0);
    state.failProductId = undefined;

    // 2. Company A subscribes via poll + HTTPS webhook
    const subRes = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "subscribe_to_events",
      {
        eventTypes: ["order.created", "sales.threshold_reached"],
        mode: "webhook",
        webhookUrl: "https://hooks.example.com/alpha",
      },
    );
    expect(subRes.isError).not.toBe(true);

    // 3. Company B subscribes independently
    await callTool(ORG_B_ADMIN, fakeEnv, runner, "subscribe_to_events", {
      eventTypes: ["order.created", "sales.threshold_reached"],
      mode: "poll",
    });

    // 4. First order for Company A (2 * $60 = $120 >= $100 threshold) commits BOTH events atomically
    const order1 = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "create_order",
      {
        customerId: "cust_01",
        orderDate: "2026-12-11",
        items: [{ productId: "prod_01", quantity: 2 }],
      },
    );
    expect(order1.isError).not.toBe(true);
    const emitted = (order1.structuredContent?.emittedEvents ?? []) as Array<{
      eventId: string;
      eventType: string;
    }>;
    expect(emitted.map((e) => e.eventType)).toEqual([
      "order.created",
      "sales.threshold_reached",
    ]);
    // Verify minimal safe payload (no phone/address/email PII)
    const orderEvt = state.outbox.find((e) => e.eventType === "order.created")!;
    expect(JSON.stringify(orderEvt.payloadJson)).not.toContain("@");
    expect(orderEvt.deliveryStatus).toBe("queued");
    expect(state.queuedMessages).toHaveLength(2);

    // 5. Simulate Queue consumer delivering the batch TWICE (duplicate delivery test)
    const webhookDeliveries: Array<{ eventId: string; orgId: string }> = [];
    const fakeWebhookFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      webhookDeliveries.push({
        eventId: headers.get("X-Stockroom-Event-Id") ?? "",
        orgId: headers.get("X-Stockroom-Org-Id") ?? "",
      });
      expect(String(input)).toBe("https://hooks.example.com/alpha");
      return Response.json({ ok: true });
    };

    const acked: string[] = [];
    const makeBatch = (msgs: Array<TenantEnvelope<OutboxQueueMessage>>) =>
      ({
        queue: EVENTS_QUEUE_NAME,
        messages: msgs.map((body, idx) => ({
          id: `msg_${idx}`,
          timestamp: new Date(),
          attempts: 1,
          body,
          ack: () => acked.push(body.payload.eventId),
          retry: () => {
            throw new Error("Unexpected retry");
          },
        })),
        ackAll: () => undefined,
        retryAll: () => undefined,
      }) as unknown as MessageBatch<TenantEnvelope<OutboxQueueMessage>>;

    await handleEventsQueueBatch(
      makeBatch(state.queuedMessages),
      fakeEnv,
      runner,
      fakeWebhookFetch,
    );
    expect(webhookDeliveries).toHaveLength(2);
    expect(acked).toHaveLength(2);
    expect(state.outbox.every((e) => e.deliveryStatus === "delivered")).toBe(true);

    // Re-deliver duplicate batch: DO ignores duplicates, webhook is NOT called again!
    await handleEventsQueueBatch(
      makeBatch(state.queuedMessages),
      fakeEnv,
      runner,
      fakeWebhookFetch,
    );
    expect(webhookDeliveries).toHaveLength(2);

    // 6. Second order in the SAME month does NOT emit a second sales.threshold_reached
    const order2 = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "create_order",
      {
        customerId: "cust_01",
        orderDate: "2026-12-12",
        items: [{ productId: "prod_01", quantity: 1 }],
      },
    );
    const emitted2 = (order2.structuredContent?.emittedEvents ?? []) as Array<{
      eventId: string;
      eventType: string;
    }>;
    expect(emitted2.map((e) => e.eventType)).toEqual(["order.created"]);

    // 7. Cross-company isolation: Company B sees ZERO events in poll inbox & list_recent_events,
    // and react_to_event returns identical "Event not found." for foreign vs missing eventId.
    const pollB = await rpcCall<{ events: unknown[] }>(
      ORG_B_ADMIN,
      fakeEnv,
      runner,
      "events/poll",
    );
    expect(pollB.result?.events).toHaveLength(0);

    const listB = await callTool(
      ORG_B_ADMIN,
      fakeEnv,
      runner,
      "list_recent_events",
      {},
    );
    expect((listB.structuredContent?.events as unknown[])).toHaveLength(0);

    const thresholdEvt = state.outbox.find(
      (e) => e.eventType === "sales.threshold_reached",
    )!;
    const foreignReact = await callTool(
      ORG_B_ADMIN,
      fakeEnv,
      runner,
      "react_to_event",
      { eventId: thresholdEvt.eventId },
    );
    const missingReact = await callTool(
      ORG_B_ADMIN,
      fakeEnv,
      runner,
      "react_to_event",
      { eventId: "evt_does_not_exist" },
    );
    expect(foreignReact.isError).toBe(true);
    expect(foreignReact.content?.[0]?.text).toBe(
      `Event '${thresholdEvt.eventId}' not found.`,
    );
    expect(missingReact.content?.[0]?.text).toBe(
      "Event 'evt_does_not_exist' not found.",
    );

    // 8. Event -> Workflow Task + TaskStatus widget integration for Company A
    const reactA = await callTool(
      ORG_A_ADMIN,
      fakeEnv,
      runner,
      "react_to_event",
      { eventId: thresholdEvt.eventId },
    );
    expect(reactA.isError).not.toBe(true);
    expect(String(reactA.structuredContent?.taskId)).toMatch(/^rpt_/);
    expect(state.createdWorkflows).toHaveLength(1);
  });
});
