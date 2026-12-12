/// <reference path="../node_modules/@cloudflare/vitest-plugin/types/cloudflare-test.d.ts" />
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import type { QueryExecutor } from "../src/db/client.js";
import {
  AUDITABLE_IMPORT_QUERIES,
  type ImportBatchMessage,
} from "../src/db/imports.js";
import { AUDITABLE_BUSINESS_QUERIES } from "../src/db/queries.js";
import {
  ORDER_IMPORTS_DLQ_NAME,
  ORDER_IMPORTS_QUEUE_NAME,
  handleOrderImportQueueBatch,
} from "../src/queues/order-import-consumer.js";
import { createServer } from "../src/server.js";
import type { TenantContext, TenantEnvelope } from "../src/tenant/context.js";
import type { TenantRouterRunner } from "../src/tenant/router.js";

interface StoredImportHeader {
  orgId: string;
  importId: string;
  createdByUserId: string;
  status: "queued" | "processing" | "completed" | "completed_with_errors" | "refused";
  refusalReason: string | null;
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

interface StoredImportRow {
  orgId: string;
  importId: string;
  rowNumber: number;
  status: "done" | "failed";
  orderId: string | null;
  errorReason: string | null;
}

interface FakeNeonDbState {
  transientFail: boolean;
  imports: Map<string, StoredImportHeader>;
  importRows: Map<string, StoredImportRow>;
  savedOrders: Array<{ orgId: string; orderId: string; customerId: string }>;
}

function importKey(orgId: string, importId: string) {
  return `${orgId}:${importId}`;
}

function rowKey(orgId: string, importId: string, rowNumber: number) {
  return `${orgId}:${importId}:${rowNumber}`;
}

function createFakeTenantRunner(state: FakeNeonDbState): TenantRouterRunner {
  const recompute = (orgId: string, importId: string) => {
    const header = state.imports.get(importKey(orgId, importId));
    if (!header) return null;
    const rows = Array.from(state.importRows.values()).filter(
      (r) => r.orgId === orgId && r.importId === importId,
    );
    const done = rows.filter((r) => r.status === "done").length;
    const failed = rows.filter((r) => r.status === "failed").length;
    header.rowsDone = done;
    header.rowsFailed = failed;
    if (header.status !== "refused") {
      if (done + failed >= header.totalRows) {
        header.status = failed > 0 ? "completed_with_errors" : "completed";
        header.completedAt ??= new Date().toISOString();
      } else {
        header.status = "processing";
      }
    }
    header.updatedAt = new Date().toISOString();
    return header;
  };

  return async <T>(
    ctx: TenantContext,
    fn: (db: QueryExecutor) => Promise<T>,
  ): Promise<{ result: T; source: string }> => {
    const db: QueryExecutor = {
      async query<R>(sql: string, params: unknown[] = []): Promise<R[]> {
        if (state.transientFail && !sql.includes("public.imports")) {
          const err = new Error("Simulated transient Neon outage") as Error & {
            code?: string;
          };
          err.code = "ETIMEDOUT";
          throw err;
        }

        if (sql.includes("INSERT INTO public.imports")) {
          const [orgId, importId, createdByUserId, totalRows] = params as [
            string,
            string,
            string,
            number,
          ];
          const now = new Date().toISOString();
          const rec: StoredImportHeader = {
            orgId,
            importId,
            createdByUserId,
            status: "queued",
            refusalReason: null,
            totalRows,
            rowsDone: 0,
            rowsFailed: 0,
            createdAt: now,
            updatedAt: now,
            completedAt: null,
          };
          state.imports.set(importKey(orgId, importId), rec);
          return [rec as unknown as R];
        }

        if (sql.includes("WHERE org_id = $1 AND import_id = $2 AND created_by_user_id = $3")) {
          const [orgId, importId, userId] = params as [string, string, string];
          const rec = state.imports.get(importKey(orgId, importId));
          if (!rec || rec.createdByUserId !== userId) return [];
          return [rec as unknown as R];
        }

        if (sql.includes("FROM public.imports") && sql.includes("WHERE org_id = $1 AND import_id = $2")) {
          const [orgId, importId] = params as [string, string];
          const rec = state.imports.get(importKey(orgId, importId));
          return rec ? [rec as unknown as R] : [];
        }

        if (sql.includes("FROM public.import_rows") && sql.includes("ORDER BY row_number")) {
          const [orgId, importId, limit] = params as [string, string, number];
          return Array.from(state.importRows.values())
            .filter(
              (r) =>
                r.orgId === orgId &&
                r.importId === importId &&
                r.status === "failed",
            )
            .sort((a, b) => a.rowNumber - b.rowNumber)
            .slice(0, limit)
            .map((r) => ({
              rowNumber: r.rowNumber,
              errorReason: r.errorReason ?? "Unknown",
            })) as unknown as R[];
        }

        if (sql.includes("SET") && sql.includes("refusal_reason = $3")) {
          const [orgId, importId, reason] = params as [string, string, string];
          const rec = state.imports.get(importKey(orgId, importId));
          if (rec) {
            rec.status = "refused";
            rec.refusalReason = reason;
            rec.completedAt ??= new Date().toISOString();
          }
          return [] as R[];
        }

        if (sql.includes("FROM public.import_rows") && sql.includes("row_number = $3")) {
          const [orgId, importId, rowNumber] = params as [string, string, number];
          const r = state.importRows.get(rowKey(orgId, importId, rowNumber));
          return r ? ([{ status: r.status, orderId: r.orderId }] as unknown as R[]) : [];
        }

        if (sql.includes("INSERT INTO public.import_rows")) {
          const [orgId, importId, rowNumber, status, orderId, errorReason] =
            params as [
              string,
              string,
              number,
              "done" | "failed",
              string | null,
              string | null,
            ];
          const key = rowKey(orgId, importId, rowNumber);
          if (!state.importRows.has(key)) {
            state.importRows.set(key, {
              orgId,
              importId,
              rowNumber,
              status,
              orderId,
              errorReason,
            });
          }
          return [] as R[];
        }

        if (sql.includes("UPDATE public.imports i") && sql.includes("FROM counts")) {
          const [orgId, importId] = params as [string, string];
          const updated = recompute(orgId, importId);
          return updated ? [updated as unknown as R] : [];
        }

        if (sql.includes("FROM public.customers")) {
          const customerId = params[1];
          if (ctx.orgId === "org_alpha" && customerId === "cust_01") {
            return [{ customerId: "cust_01", name: "Al-Noor Pharmacy" } as unknown as R];
          }
          return [];
        }

        if (sql.includes("FROM public.products")) {
          const requestedIds = (params[1] as string[] | undefined) ?? [];
          if (ctx.orgId !== "org_alpha") return [];
          const rows = [
            {
              productId: "prod_01",
              name: "Insulin Cooler Pack",
              catalogPriceCents: 2500,
              active: true,
            },
          ].filter((p) => requestedIds.includes(p.productId));
          return rows as unknown as R[];
        }

        if (sql.includes("INSERT INTO public.orders")) {
          const [orgId, orderId, customerId] = params as [string, string, string];
          state.savedOrders.push({ orgId, orderId, customerId });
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

const ORG_A_USER: TenantContext = {
  orgId: "org_alpha",
  orgName: "Alpha Distributors",
  userId: "user_a1",
  userName: "Ayesha Khan",
  email: "ayesha@alpha.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-a1",
};

const ORG_B_USER: TenantContext = {
  orgId: "org_beta",
  orgName: "Beta Retailers",
  userId: "user_b1",
  userName: "Omar Tariq",
  email: "omar@beta.test",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE_SHARED",
  requestId: "req-b1",
};

async function seedD1Memberships() {
  const db = env.AUTH_DB;
  await db
    .prepare(
      `INSERT OR REPLACE INTO user (id, name, email, emailVerified, createdAt, updatedAt)
       VALUES ('user_a1', 'Ayesha Khan', 'ayesha@alpha.test', 1, datetime('now'), datetime('now')),
              ('user_b1', 'Omar Tariq', 'omar@beta.test', 1, datetime('now'), datetime('now'))`,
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
       VALUES ('mem_a1', 'org_alpha', 'user_a1', 'admin', datetime('now')),
              ('mem_b1', 'org_beta', 'user_b1', 'admin', datetime('now'))`,
    )
    .run();
}

describe("Step 12: Background CSV order imports with Cloudflare Queues", () => {
  beforeAll(async () => {
    const testBindings = env as unknown as { TEST_MIGRATIONS: D1Migration[] };
    await applyD1Migrations(env.AUTH_DB, testBindings.TEST_MIGRATIONS);
    await seedD1Memberships();
  });

  it("audits every business & import SQL query for explicit org_id scoping", () => {
    const allQueries = [...AUDITABLE_BUSINESS_QUERIES, ...AUDITABLE_IMPORT_QUERIES];
    const names = allQueries.map((q) => q.name);
    expect(names).toContain("imports:create");
    expect(names).toContain("import_rows:record");
    for (const q of allQueries) {
      expect(q.sql).toMatch(/org_id\s*=\s*\$1|\borg_id\b/i);
    }
  });

  it("exposes /health with queueBound=true and rejects unauthenticated /mcp", async () => {
    const healthRes = await exports.default.fetch("https://example.com/health");
    expect(healthRes.status).toBe(200);
    const body = (await healthRes.json()) as {
      server: string;
      queueBound: boolean;
      durableObjectBound: boolean;
    };
    expect(body.server).toBe("learn-mcp-step-12");
    expect(body.queueBound).toBe(true);
    expect(body.durableObjectBound).toBe(true);

    const mcpRes = await exports.default.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(mcpRes.status).toBe(401);
  });

  it("batches 55 rows into 2 queue messages, processes idempotently on duplicate delivery, and reports bad rows", async () => {
    await seedD1Memberships();
    const state: FakeNeonDbState = {
      transientFail: false,
      imports: new Map(),
      importRows: new Map(),
      savedOrders: [],
    };
    const runner = createFakeTenantRunner(state);

    const sentEnvelopes: Array<TenantEnvelope<ImportBatchMessage>> = [];
    const customEnv = {
      ...env,
      ORDER_IMPORTS_QUEUE: {
        async send(body: TenantEnvelope<ImportBatchMessage>) {
          sentEnvelopes.push(body);
        },
        async sendBatch(msgs: Iterable<{ body: TenantEnvelope<ImportBatchMessage> }>) {
          for (const m of msgs) sentEnvelopes.push(m.body);
        },
      },
    } as unknown as Env;

    const lines = ["customer_id,product_id,quantity,order_date"];
    for (let i = 1; i <= 53; i++) {
      lines.push("cust_01,prod_01,2,2026-12-01");
    }
    lines.push("cust_missing,prod_01,2,2026-12-01");
    lines.push("cust_01,prod_01,-4,2026-99-99");

    const importRes = await callTool(
      ORG_A_USER,
      customEnv,
      runner,
      "bulk_import_orders",
      { csv: lines.join("\n") },
    );
    expect(importRes.isError).not.toBe(true);
    const importId = String(importRes.structuredContent?.importId);
    expect(importRes.structuredContent?.totalRows).toBe(55);
    expect(importRes.structuredContent?.batchCount).toBe(2);
    expect(sentEnvelopes).toHaveLength(2);
    expect(sentEnvelopes[0].orgId).toBe("org_alpha");
    expect(sentEnvelopes[0].payload.rows).toHaveLength(50);
    expect(sentEnvelopes[1].payload.rows).toHaveLength(5);

    const makeBatch = (bodies: Array<TenantEnvelope<ImportBatchMessage>>, queueName = ORDER_IMPORTS_QUEUE_NAME) => {
      const acks: number[] = [];
      const retries: number[] = [];
      const batch = {
        queue: queueName,
        messages: bodies.map((body, idx) => ({
          id: `msg-${idx}`,
          timestamp: new Date(),
          body,
          attempts: 1,
          ack: () => acks.push(idx),
          retry: () => retries.push(idx),
        })),
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<TenantEnvelope<ImportBatchMessage>>;
      return { batch, acks, retries };
    };

    // Deliver BOTH batches, then deliver batch 0 AGAIN to verify at-least-once idempotency
    const run1 = makeBatch(sentEnvelopes);
    await handleOrderImportQueueBatch(run1.batch, env, runner);
    expect(run1.acks).toHaveLength(2);

    const duplicateRun = makeBatch([sentEnvelopes[0]]);
    await handleOrderImportQueueBatch(duplicateRun.batch, env, runner);
    expect(duplicateRun.acks).toHaveLength(1);

    expect(state.savedOrders).toHaveLength(53);

    const statusRes = await callTool(
      ORG_A_USER,
      customEnv,
      runner,
      "get_import_status",
      { importId },
    );
    expect(statusRes.structuredContent?.status).toBe("completed_with_errors");
    expect(statusRes.structuredContent?.finished).toBe(true);
    expect(statusRes.structuredContent?.rowsDone).toBe(53);
    expect(statusRes.structuredContent?.rowsFailed).toBe(2);
    expect(
      (statusRes.structuredContent?.failures as Array<{ rowNumber: number }>)[0].rowNumber,
    ).toBe(54);

    // Company B cannot view Company A's import status
    const crossStatus = await callTool(
      ORG_B_USER,
      customEnv,
      runner,
      "get_import_status",
      { importId },
    );
    expect(crossStatus.isError).toBe(true);
  });

  it("refuses remaining queued batches if the user is removed mid-import, and handles DLQ cleanup on transient exhaustion", async () => {
    await seedD1Memberships();
    const state: FakeNeonDbState = {
      transientFail: false,
      imports: new Map(),
      importRows: new Map(),
      savedOrders: [],
    };
    const runner = createFakeTenantRunner(state);
    const sentEnvelopes: Array<TenantEnvelope<ImportBatchMessage>> = [];
    const customEnv = {
      ...env,
      ORDER_IMPORTS_QUEUE: {
        async send(body: TenantEnvelope<ImportBatchMessage>) {
          sentEnvelopes.push(body);
        },
        async sendBatch(msgs: Iterable<{ body: TenantEnvelope<ImportBatchMessage> }>) {
          for (const m of msgs) sentEnvelopes.push(m.body);
        },
      },
    } as unknown as Env;

    const csvLines = ["customer_id,product_id,quantity,order_date"];
    for (let i = 1; i <= 52; i++) {
      csvLines.push("cust_01,prod_01,1,2026-12-01");
    }

    const res = await callTool(ORG_A_USER, customEnv, runner, "bulk_import_orders", {
      csv: csvLines.join("\n"),
    });
    const importId = String(res.structuredContent?.importId);

    // Process batch 1 (50 rows) while user_a1 is active
    await handleOrderImportQueueBatch(
      {
        queue: ORDER_IMPORTS_QUEUE_NAME,
        messages: [
          {
            id: "b1",
            timestamp: new Date(),
            body: sentEnvelopes[0],
            attempts: 1,
            ack: () => undefined,
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<TenantEnvelope<ImportBatchMessage>>,
      env,
      runner,
    );
    expect(state.savedOrders).toHaveLength(50);

    // Remove user_a1 from org_alpha in D1 BEFORE batch 2 runs
    await env.AUTH_DB
      .prepare(`DELETE FROM member WHERE organizationId = 'org_alpha' AND userId = 'user_a1'`)
      .run();

    let acked = false;
    await handleOrderImportQueueBatch(
      {
        queue: ORDER_IMPORTS_QUEUE_NAME,
        messages: [
          {
            id: "b2",
            timestamp: new Date(),
            body: sentEnvelopes[1],
            attempts: 1,
            ack: () => {
              acked = true;
            },
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<TenantEnvelope<ImportBatchMessage>>,
      env,
      runner,
    );
    expect(acked).toBe(true);
    expect(state.savedOrders).toHaveLength(50);

    const refusedHeader = state.imports.get(importKey("org_alpha", importId));
    expect(refusedHeader?.status).toBe("refused");
    expect(refusedHeader?.refusalReason).toContain("no longer a member");

    // Re-seed membership and test transient retry + DLQ finalization on another import
    await seedD1Memberships();
    sentEnvelopes.length = 0;
    const dlqImport = await callTool(ORG_A_USER, customEnv, runner, "bulk_import_orders", {
      csv: "customer_id,product_id,quantity,order_date\ncust_01,prod_01,3,2026-12-01",
    });
    const dlqImportId = String(dlqImport.structuredContent?.importId);

    // Transient failure triggers retry on main queue
    state.transientFail = true;
    let retried = false;
    await handleOrderImportQueueBatch(
      {
        queue: ORDER_IMPORTS_QUEUE_NAME,
        messages: [
          {
            id: "m-retry",
            timestamp: new Date(),
            body: sentEnvelopes[0],
            attempts: 1,
            ack: () => undefined,
            retry: () => {
              retried = true;
            },
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<TenantEnvelope<ImportBatchMessage>>,
      env,
      runner,
    );
    expect(retried).toBe(true);

    // When DLQ receives the message after Neon recovers, it marks rows failed so the import finishes
    state.transientFail = false;
    let dlqAcked = false;
    await handleOrderImportQueueBatch(
      {
        queue: ORDER_IMPORTS_DLQ_NAME,
        messages: [
          {
            id: "m-dlq",
            timestamp: new Date(),
            body: sentEnvelopes[0],
            attempts: 4,
            ack: () => {
              dlqAcked = true;
            },
            retry: () => undefined,
          },
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as unknown as MessageBatch<TenantEnvelope<ImportBatchMessage>>,
      env,
      runner,
    );
    expect(dlqAcked).toBe(true);

    const dlqStatus = await callTool(ORG_A_USER, customEnv, runner, "get_import_status", {
      importId: dlqImportId,
    });
    expect(dlqStatus.structuredContent?.finished).toBe(true);
    expect(dlqStatus.structuredContent?.rowsFailed).toBe(1);
    expect(dlqStatus.structuredContent?.status).toBe("completed_with_errors");
  });
});
