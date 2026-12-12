/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import {
  processStripeWebhookEvent,
  signStripeWebhookPayload,
  verifyStripeSignature,
} from "../src/billing/stripe.js";
import type { QueryExecutor } from "../src/db/client.js";
import { getCompanyBillingStub } from "../src/durable-objects/user-state.js";
import { handleOrderImportQueueBatch } from "../src/queues/order-import-consumer.js";
import { createServer } from "../src/server.js";
import type { TenantContext, TenantEnvelope } from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";
import { authorizeAndPublishReport } from "../src/workflows/sales-report.js";

const BILL_A_ADMIN: TenantContext = {
  orgId: "org_bill_alpha",
  orgName: "Alpha Billing Corp",
  userId: "user_ba_admin",
  userName: "Amna",
  email: "amna@alpha.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-bill-a-admin",
};

const BILL_A_MEMBER: TenantContext = {
  ...BILL_A_ADMIN,
  userId: "user_ba_member",
  userName: "Zain",
  email: "zain@alpha.test",
  role: "member",
  requestId: "req-bill-a-member",
};

const BILL_B_ADMIN: TenantContext = {
  orgId: "org_bill_beta",
  orgName: "Beta Billing Ltd",
  userId: "user_bb_admin",
  userName: "Raza",
  email: "raza@beta.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-bill-b-admin",
};

interface FakeBillingDbState {
  subscriptions: Map<
    string,
    { planId: string; status: string; lastEventCreatedAt: number; customerId?: string; subId?: string }
  >;
  sessions: Map<string, { orgId: string; planId: string; status: string }>;
  processedEvents: Set<string>;
  refusedImports: Array<{ importId: string; reason: string }>;
  refusedReports: Array<{ runId: string; reason: string }>;
}

function createBillingRunner(state: FakeBillingDbState): TenantRouterRunner {
  return async <T>(ctx: TenantContext, fn: (db: QueryExecutor) => Promise<T>) => {
    const db: QueryExecutor = {
      async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
        if (sql.includes("FROM public.company_subscriptions")) {
          const [orgId] = params as [string];
          expect(orgId).toBe(ctx.orgId);
          const sub = state.subscriptions.get(orgId);
          return (
            sub
              ? [{ ...sub, last_event_created_at: sub.lastEventCreatedAt }]
              : []
          ) as unknown as R[];
        }
        if (sql.includes("INSERT INTO public.stripe_checkout_sessions")) {
          const [sessionId, orgId, planId] = params as [string, string, string];
          expect(orgId).toBe(ctx.orgId);
          state.sessions.set(sessionId, { orgId, planId, status: "pending" });
          return [] as R[];
        }
        if (sql.includes("INSERT INTO public.stripe_webhook_events")) {
          const [eventId] = params as [string];
          if (state.processedEvents.has(eventId)) return [] as R[];
          state.processedEvents.add(eventId);
          return [{ event_id: eventId }] as unknown as R[];
        }
        if (sql.includes("INSERT INTO public.company_subscriptions")) {
          const [orgId, planId, status, customerId, subId, created] = params as [
            string,
            string,
            string,
            string | null,
            string | null,
            number,
          ];
          expect(orgId).toBe(ctx.orgId);
          state.subscriptions.set(orgId, {
            planId,
            status,
            lastEventCreatedAt: Number(created),
            customerId: customerId ?? undefined,
            subId: subId ?? undefined,
          });
          return [] as R[];
        }
        if (sql.includes("UPDATE public.stripe_checkout_sessions")) {
          const [, sessionId] = params as [string, string];
          const s = state.sessions.get(sessionId);
          if (s) s.status = "completed";
          return [] as R[];
        }
        if (sql.includes("UPDATE public.imports") && sql.includes("status = 'refused'")) {
          const [, importId, reason] = params as [string, string, string];
          state.refusedImports.push({ importId, reason });
          return [] as R[];
        }
        if (sql.includes("UPDATE public.reports") && sql.includes("status = 'refused'")) {
          const [, runId, reason] = params as [string, string, string];
          state.refusedReports.push({ runId, reason });
          return [] as R[];
        }
        return [] as R[];
      },
    };
    const result = await fn(db);
    return { result, source: "billing-test-stub" };
  };
}

async function seedD1() {
  await env.AUTH_DB.prepare(
    `INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
     VALUES ('user_ba_admin', 'Amna', 'amna@alpha.test', 1, datetime('now'), datetime('now')),
            ('user_ba_member', 'Zain', 'zain@alpha.test', 1, datetime('now'), datetime('now')),
            ('user_bb_admin', 'Raza', 'raza@beta.test', 1, datetime('now'), datetime('now'))`,
  ).run();
  await env.AUTH_DB.prepare(
    `INSERT OR REPLACE INTO organization (id, name, slug, createdAt)
     VALUES ('org_bill_alpha', 'Alpha Billing Corp', 'alpha-bill', datetime('now')),
            ('org_bill_beta', 'Beta Billing Ltd', 'beta-bill', datetime('now'))`,
  ).run();
  await env.AUTH_DB.prepare(
    `INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt)
     VALUES ('mem_baa', 'org_bill_alpha', 'user_ba_admin', 'admin', datetime('now')),
            ('mem_bam', 'org_bill_alpha', 'user_ba_member', 'member', datetime('now')),
            ('mem_bba', 'org_bill_beta', 'user_bb_admin', 'admin', datetime('now'))`,
  ).run();
}

async function callBillingTool(
  ctx: TenantContext,
  runner: TenantRouterRunner,
  toolName: string,
  args: Record<string, unknown> = {},
  customEnv: Env = env,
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
    {
      authInfo: {
        token: "",
        clientId: "bill-test",
        scopes: ["sales:read", "sales:write"],
        extra: { tenantContext: ctx },
      },
    },
  );
  const json = (await res.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ text?: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };
  await transport.close();
  return json.result;
}

describe("Step 20 Billing Security, Stripe Webhooks, Concurrency & Distribution", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
    await seedD1();
  });

  it("refuses upgrade from non-admin member while allowing owner/admin Checkout outside chat", async () => {
    const state: FakeBillingDbState = {
      subscriptions: new Map(),
      sessions: new Map(),
      processedEvents: new Set(),
      refusedImports: [],
      refusedReports: [],
    };
    const runner = createBillingRunner(state);

    const memberAttempt = await callBillingTool(
      BILL_A_MEMBER,
      runner,
      "request_plan_upgrade",
      { targetPlan: "pro" },
    );
    expect(memberAttempt?.isError).toBe(true);
    expect(memberAttempt?.content?.[0]?.text).toMatch(/admin or owner/i);
    expect(state.sessions.size).toBe(0);

    const adminAttempt = await callBillingTool(
      BILL_A_ADMIN,
      runner,
      "request_plan_upgrade",
      { targetPlan: "pro" },
    );
    expect(adminAttempt?.isError).not.toBe(true);
    expect(adminAttempt?.structuredContent?.orgId).toBe("org_bill_alpha");
    expect(String(adminAttempt?.structuredContent?.checkoutUrl)).toContain(
      "checkout.stripe.com",
    );
    expect(state.sessions.size).toBe(1);
  });

  it("verifies Stripe signatures, ignores spoofed metadata, deduplicates events, and ignores out-of-order events", async () => {
    const state: FakeBillingDbState = {
      subscriptions: new Map(),
      sessions: new Map([
        ["cs_test_company_a", { orgId: "org_bill_alpha", planId: "pro", status: "pending" }],
      ]),
      processedEvents: new Set(),
      refusedImports: [],
      refusedReports: [],
    };
    const runner = createBillingRunner(state);
    const lookup = async (
      sessionId?: string | null,
      subscriptionId?: string | null,
    ) => {
      if (sessionId) {
        const found = state.sessions.get(sessionId);
        if (found) return { orgId: found.orgId, planId: found.planId };
      }
      if (subscriptionId) {
        for (const [orgId, sub] of state.subscriptions.entries()) {
          if (sub.subId === subscriptionId) {
            return { orgId, planId: sub.planId };
          }
        }
      }
      return null;
    };

    const webhookSecret = "whsec_test_step20_secret";
    const body = JSON.stringify({
      id: "evt_upgrade_1",
      type: "checkout.session.completed",
      created: 2000,
      data: {
        object: {
          id: "cs_test_company_a",
          customer: "cus_alpha",
          subscription: "sub_alpha_1",
          metadata: { orgId: "org_bill_beta" }, // Attempted spoof toward Company B!
        },
      },
    });
    const sig = await signStripeWebhookPayload(body, webhookSecret);
    expect((await verifyStripeSignature(body, sig, webhookSecret)).ok).toBe(true);
    expect((await verifyStripeSignature(body, "t=1,v1=deadbeef", webhookSecret)).ok).toBe(false);

    // 1. Apply event -> upgrades Alpha ONLY, Beta stays untouched
    const first = await processStripeWebhookEvent(env, JSON.parse(body), {
      runTenant: runner,
      lookupTarget: lookup,
    });
    expect(first.orgId).toBe("org_bill_alpha");
    expect(first.planId).toBe("pro");
    expect(state.subscriptions.get("org_bill_alpha")?.planId).toBe("pro");
    expect(state.subscriptions.get("org_bill_beta")).toBeUndefined();

    // 2. Duplicate delivery -> ignored cleanly
    const dup = await processStripeWebhookEvent(env, JSON.parse(body), {
      runTenant: runner,
      lookupTarget: lookup,
    });
    expect(dup.duplicate).toBe(true);

    // 3. Out-of-order older event arriving late -> does NOT overwrite newer upgrade
    const older = await processStripeWebhookEvent(
      env,
      {
        id: "evt_stale_older",
        type: "customer.subscription.deleted",
        created: 1500,
        data: { object: { id: "sub_alpha_1", status: "canceled" } },
      },
      { runTenant: runner, lookupTarget: lookup },
    );
    expect(older.staleIgnored).toBe(true);
    expect(state.subscriptions.get("org_bill_alpha")?.planId).toBe("pro");
    expect(state.subscriptions.get("org_bill_alpha")?.status).toBe("active");
  });

  it("serializes 20 concurrent calls in CompanyBilling DO without exceeding limit and isolates tenants", async () => {
    const stubA = getCompanyBillingStub(env, "org_concurrent_a");
    const stubB = getCompanyBillingStub(env, "org_concurrent_b");
    await stubA.syncSubscriptionState({
      orgId: "org_concurrent_a",
      planId: "free",
      status: "active",
    });

    // Fire 20 simultaneous quota checks with monthly limit 5
    const decisions = await Promise.all(
      Array.from({ length: 20 }, () =>
        stubA.checkAndConsumeQuota({
          orgId: "org_concurrent_a",
          planId: "free",
          status: "active",
          overrideLimit: 5,
        }),
      ),
    );
    const allowedCount = decisions.filter((d) => d.allowed).length;
    const blockedCount = decisions.filter((d) => !d.allowed).length;
    expect(allowedCount).toBe(5);
    expect(blockedCount).toBe(15);

    // Company B's Durable Object usage remains 0
    const bUsage = await stubB.getUsage("org_concurrent_b");
    expect(bUsage.usedCalls).toBe(0);
  });

  it("refuses queued CSV imports and report publication at runtime if subscription is cancelled", async () => {
    const state: FakeBillingDbState = {
      subscriptions: new Map([
        ["org_bill_alpha", { planId: "pro", status: "cancelled", lastEventCreatedAt: 3000 }],
      ]),
      sessions: new Map(),
      processedEvents: new Set(),
      refusedImports: [],
      refusedReports: [],
    };
    const runner = createBillingRunner(state);

    // Sync DO to cancelled
    await getCompanyBillingStub(env, "org_bill_alpha").syncSubscriptionState({
      orgId: "org_bill_alpha",
      planId: "free",
      status: "cancelled",
      eventCreatedAt: 3000,
    });

    let acked = false;
    const envelope: TenantEnvelope<{
      importId: string;
      batchIndex: number;
      rows: Array<{ rowNumber: number; customerId: string; productId: string; quantityRaw: string; orderDateRaw: string }>;
    }> = {
      orgId: "org_bill_alpha",
      userId: "user_ba_admin",
      requestId: "req-imp-cancel",
      payload: {
        importId: "imp_cancelled_1",
        batchIndex: 0,
        rows: [
          { rowNumber: 1, customerId: "c1", productId: "p1", quantityRaw: "1", orderDateRaw: "2026-10-01" },
        ],
      },
    };
    await handleOrderImportQueueBatch(
      {
        queue: "learn-mcp-step-20-order-imports",
        messages: [
          {
            id: "msg-1",
            body: envelope,
            ack: () => {
              acked = true;
            },
            retry: () => {},
          },
        ],
      } as unknown as MessageBatch<never>,
      env,
      runner,
    );
    expect(acked).toBe(true);
    expect(state.refusedImports[0]?.importId).toBe("imp_cancelled_1");

    const pub = await authorizeAndPublishReport(
      env,
      {
        orgId: "org_bill_alpha",
        userId: "user_ba_admin",
        requestId: "req-rpt-cancel",
        payload: { runId: "rpt_cancelled_1", year: 2026, months: 12 },
      },
      "user_ba_admin",
      runner,
    );
    expect(pub.status).toBe("refused");
    expect(pub.refusalReason).toMatch(/cancelled/i);

    // Cancelled company still blocked from normal tools, while get_my_plan stays accessible
    const blockedRead = await callBillingTool(BILL_A_ADMIN, runner, "list_orders", {});
    expect(blockedRead?.isError).toBe(true);
    const planView = await callBillingTool(BILL_A_ADMIN, runner, "get_my_plan", {});
    expect(planView?.isError).not.toBe(true);
  });

  it("serves PlanStatus widget and honors CHATGPT_LISTING_MODE compliance toggle", async () => {
    const state: FakeBillingDbState = {
      subscriptions: new Map(),
      sessions: new Map(),
      processedEvents: new Set(),
      refusedImports: [],
      refusedReports: [],
    };
    const runner = createBillingRunner(state);

    const preview = await exports.default.fetch(
      "https://learn-mcp-step-20.otc-usman.workers.dev/widget-preview/plan-status",
    );
    expect(preview.status).toBe(200);
    expect(await preview.text()).toMatch(/<!doctype html>/i);

    const listingEnv = { ...env, CHATGPT_LISTING_MODE: "true" } as unknown as Env;
    const planRes = await callBillingTool(
      BILL_B_ADMIN,
      runner,
      "get_my_plan",
      {},
      listingEnv,
    );
    expect(planRes?.structuredContent?.listingMode).toBe(true);
    expect(planRes?.structuredContent?.plans).toBeUndefined();

    const upgradeInChatGpt = await callBillingTool(
      BILL_B_ADMIN,
      runner,
      "request_plan_upgrade",
      { targetPlan: "pro" },
      listingEnv,
    );
    expect(upgradeInChatGpt?.isError).toBe(true);
    expect(upgradeInChatGpt?.content?.[0]?.text).toMatch(/ChatGPT directory mode/i);
  });
});
