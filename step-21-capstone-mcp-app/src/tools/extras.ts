import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listUserCompanies } from "../auth/better-auth.js";
import { searchSupplierTerms } from "../db/inventory.js";
import {
  createEmbedder,
  DEFAULT_SIMILARITY_THRESHOLD,
  toPgVectorLiteral,
} from "../embeddings/embedder.js";
import { LIST_AUDIT_LOGS_SQL, type AuditLogRecord } from "../security/audit.js";
import { sanitizeUntrustedText } from "../security/untrusted.js";
import {
  createTenantEnvelope,
  requireAdminRole,
  type TenantContext,
} from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

function getThreshold(env: Env): number {
  const raw = (env as unknown as { POLICY_SIMILARITY_THRESHOLD?: string })
    .POLICY_SIMILARITY_THRESHOLD;
  const parsed = raw ? Number(raw) : DEFAULT_SIMILARITY_THRESHOLD;
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1
    ? parsed
    : DEFAULT_SIMILARITY_THRESHOLD;
}

function resolveWorkerEmbedder(env: Env) {
  const raw = env as unknown as {
    AI?: unknown;
    EMBEDDING_MODE?: string;
  };
  return createEmbedder({
    ai: raw.AI,
    mode: raw.EMBEDDING_MODE,
  });
}

export function registerInventoryExtrasTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  const embedder = resolveWorkerEmbedder(env);
  const threshold = getThreshold(env);

  server.registerTool(
    "search_supplier_terms",
    {
      title: "Search supplier terms & audit policy (pgvector)",
      description:
        "Semantic search over this company's embedded supplier terms, MOQs, lead times, and write-off audit policies in pgvector (`supplier_policy_passages`). Always cite returned `documentId` and `line` numbers; if `abstained` is true, state that policy documents do not cover the question.",
      inputSchema: z.object({
        query: z.string().min(2).max(500).describe("Policy or supplier-terms question."),
        limit: z.number().int().min(1).max(8).default(4).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      try {
        const [queryVec] = await embedder.embed([query]);
        const vectorLiteral = toPgVectorLiteral(queryVec);
        const { result } = await runForTenant((db) =>
          searchSupplierTerms(db, caller.orgId, vectorLiteral, threshold, limit ?? 4),
        );
        return {
          content: [
            {
              type: "text" as const,
              text: result.abstained
                ? `Abstained: no supplier or audit policy passages met similarity threshold (${threshold}).`
                : result.matches
                    .map(
                      (m) =>
                        `[${m.documentId}:${m.line}] (${m.similarity.toFixed(3)}) ${m.content}`,
                    )
                    .join("\n"),
            },
          ],
          structuredContent: {
            orgId: caller.orgId,
            threshold,
            ...result,
          },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "find_inventory_items",
    {
      title: "Semantic + SKU search across inventory catalog",
      description:
        "Find warehouse SKUs by natural-language description (pgvector cosine similarity on `inventory_items.description_embedding`) plus exact/substring SKU or name fallback.",
      inputSchema: z.object({
        query: z.string().min(2).max(300).describe("Item description, SKU prefix, or storage need."),
        limit: z.number().int().min(1).max(20).default(8).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ query, limit }) => {
      try {
        const pageLimit = Math.min(Math.max(limit ?? 8, 1), 20);
        const [queryVec] = await embedder.embed([query]);
        const vectorLiteral = toPgVectorLiteral(queryVec);
        const likePattern = `%${query.trim()}%`;

        const { result: items } = await runForTenant((db) =>
          db.query<{
            sku: string;
            name: string;
            category: string;
            qtyOnHand: number;
            reorderPoint: number;
            unitCostCents: number;
            supplierName: string;
            score: number;
          }>(
            `SELECT
               i.sku,
               i.name,
               i.category,
               i.qty_on_hand::int AS "qtyOnHand",
               i.reorder_point::int AS "reorderPoint",
               i.unit_cost_cents::int AS "unitCostCents",
               s.name AS "supplierName",
               CASE
                 WHEN i.description_embedding IS NOT NULL
                   THEN GREATEST(
                     (1 - (i.description_embedding <=> $2::vector(1024)))::float,
                     CASE WHEN i.sku ILIKE $3 OR i.name ILIKE $3 THEN 0.9 ELSE 0 END
                   )
                 WHEN i.sku ILIKE $3 OR i.name ILIKE $3 OR i.description ILIKE $3
                   THEN 0.85
                 ELSE 0.0
               END AS score
             FROM public.inventory_items i
             JOIN public.suppliers s ON s.org_id = i.org_id AND s.supplier_id = i.supplier_id
             WHERE i.org_id = $1
               AND (
                 i.sku ILIKE $3
                 OR i.name ILIKE $3
                 OR i.description ILIKE $3
                 OR (i.description_embedding IS NOT NULL AND (1 - (i.description_embedding <=> $2::vector(1024))) >= 0.35)
               )
             ORDER BY score DESC, i.sku ASC
             LIMIT $4`,
            [caller.orgId, vectorLiteral, likePattern, pageLimit],
          ),
        );

        const clean = items.map((item) => ({
          ...item,
          name: sanitizeUntrustedText(item.name),
          supplierName: sanitizeUntrustedText(item.supplierName),
        }));

        return {
          content: [
            {
              type: "text" as const,
              text:
                clean.length === 0
                  ? `No inventory items matched "${query}" for ${caller.orgName}.`
                  : clean
                      .map(
                        (i) =>
                          `- ${i.sku}: ${i.name} [${i.category}] — ${i.qtyOnHand} on hand (reorder <= ${i.reorderPoint}), $${(i.unitCostCents / 100).toFixed(2)}, supplier: ${i.supplierName}`,
                      )
                      .join("\n"),
            },
          ],
          structuredContent: { orgId: caller.orgId, items: clean },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "bulk_import_stock",
    {
      title: "Queue bulk stock count adjustments (Queues)",
      description:
        "Submit a batch of physical stock count deltas to the background Cloudflare Queue (`STOCK_IMPORTS_QUEUE`). Consumer re-verifies D1 company membership before applying rows.",
      inputSchema: z.object({
        rows: z
          .array(
            z.object({
              sku: z.string().min(1).max(64),
              deltaQty: z.number().int().min(-5000).max(5000),
              note: z.string().max(200).optional(),
            }),
          )
          .min(1)
          .max(100),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ rows }) => {
      try {
        await enforceWriteRateLimit(env, caller, "bulk_import_stock");
        const importId = `imp_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        await runForTenant((db) =>
          db.query(
            `INSERT INTO public.inventory_imports (org_id, import_id, created_by_user_id, status, total_rows)
             VALUES ($1, $2, $3, 'queued', $4)`,
            [caller.orgId, importId, caller.userId, rows.length],
          ),
        );

        const queue = (env as unknown as { STOCK_IMPORTS_QUEUE?: Queue<unknown> }).STOCK_IMPORTS_QUEUE;
        if (queue) {
          await queue.send(createTenantEnvelope(caller, { importId, rows }));
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Queued stock import ${importId} with ${rows.length} row(s). Check progress with get_stock_import_status.`,
            },
          ],
          structuredContent: { orgId: caller.orgId, importId, status: "queued", totalRows: rows.length },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "get_stock_import_status",
    {
      title: "Check background stock import status",
      description: "Inspect the status (`queued`, `completed`, `completed_with_errors`, `refused`) and processed row counts for a queued stock import.",
      inputSchema: z.object({
        importId: z.string().min(4).max(64),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ importId }) => {
      try {
        const { result } = await runForTenant((db) =>
          db.query<{
            importId: string;
            status: string;
            totalRows: number;
            rowsDone: number;
            rowsFailed: number;
            refusalReason: string | null;
          }>(
            `SELECT
               import_id AS "importId",
               status,
               total_rows::int AS "totalRows",
               rows_done::int AS "rowsDone",
               rows_failed::int AS "rowsFailed",
               refusal_reason AS "refusalReason"
             FROM public.inventory_imports
             WHERE org_id = $1 AND import_id = $2
             LIMIT 1`,
            [caller.orgId, importId],
          ),
        );
        if (!result[0]) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: `Import '${importId}' not found for ${caller.orgName}.` }],
          };
        }
        const r = result[0];
        return {
          content: [
            {
              type: "text" as const,
              text: `Import ${r.importId}: ${r.status} (${r.rowsDone}/${r.totalRows} done, ${r.rowsFailed} failed)${r.refusalReason ? ` — ${r.refusalReason}` : ""}.`,
            },
          ],
          structuredContent: { orgId: caller.orgId, ...r },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "start_valuation_report",
    {
      title: "Start durable stock valuation Workflow",
      description:
        "Launch `StockValuationWorkflow` to compute month-end inventory valuation and low-stock reorder summary in Cloudflare Workflows. Poll result with `get_valuation_status`.",
      inputSchema: z.object({}),
      scopeChallenge: requireScopes("sales:write"),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async () => {
      try {
        await enforceWriteRateLimit(env, caller, "start_valuation_report");
        const runId = `val_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        await runForTenant((db) =>
          db.query(
            `INSERT INTO public.inventory_valuations (org_id, run_id, created_by_user_id, status, progress_pct, current_step)
             VALUES ($1, $2, $3, 'running', 10, 'dispatched')`,
            [caller.orgId, runId, caller.userId],
          ),
        );

        const wf = (env as unknown as { VALUATION_WORKFLOW?: Workflow<unknown> }).VALUATION_WORKFLOW;
        if (wf) {
          await wf.create({
            id: `${caller.orgId}-${runId}`,
            params: createTenantEnvelope(caller, { runId }),
          });
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Started StockValuationWorkflow run ${runId}. Call get_valuation_status to read the valuation report.`,
            },
          ],
          structuredContent: { orgId: caller.orgId, runId, status: "running" },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "get_valuation_status",
    {
      title: "Get stock valuation Workflow report",
      description: "Read the status and summary JSON of a `StockValuationWorkflow` run started by `start_valuation_report`.",
      inputSchema: z.object({
        runId: z.string().min(4).max(64),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ runId }) => {
      try {
        const { result } = await runForTenant((db) =>
          db.query<{
            runId: string;
            status: string;
            progressPct: number;
            currentStep: string;
            summaryJson: unknown;
          }>(
            `SELECT
               run_id AS "runId",
               status,
               progress_pct::int AS "progressPct",
               current_step AS "currentStep",
               summary_json AS "summaryJson"
             FROM public.inventory_valuations
             WHERE org_id = $1 AND run_id = $2
             LIMIT 1`,
            [caller.orgId, runId],
          ),
        );
        if (!result[0]) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: `Valuation run '${runId}' not found for ${caller.orgName}.` }],
          };
        }
        const row = result[0];
        return {
          content: [
            {
              type: "text" as const,
              text: `Valuation ${row.runId}: ${row.status} (${row.progressPct}%, step=${row.currentStep})${row.summaryJson ? `\n${JSON.stringify(row.summaryJson, null, 2)}` : ""}`,
            },
          ],
          structuredContent: { orgId: caller.orgId, ...row },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "list_my_companies",
    {
      title: "List my Stockroom Inventory companies",
      description:
        "List all companies you belong to in Better Auth D1 and show the single company bound to your active OAuth token.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const companies = await listUserCompanies(env.AUTH_DB, caller.userId, caller.orgId);
        return {
          content: [
            {
              type: "text" as const,
              text: [
                `Active workspace: ${caller.orgName} (${caller.orgId}, role: ${caller.role})`,
                ...companies.map((c) => `- ${c.orgName} [${c.role}, ${c.tier}]${c.isActive ? " (ACTIVE)" : ""}`),
              ].join("\n"),
            },
          ],
          structuredContent: {
            activeOrgId: caller.orgId,
            activeOrgName: caller.orgName,
            role: caller.role,
            companies,
          },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "list_security_audit_logs",
    {
      title: "List inventory security audit logs (Admin)",
      description:
        "Admin-only tool returning redacted tool-call audit entries from `security_audit_logs` scoped to the signed-in company.",
      inputSchema: z.object({
        toolName: z.string().min(1).max(64).regex(/^[a-z0-9_]+$/i).optional(),
        outcome: z.enum(["allowed", "denied", "confirmation_required", "error"]).optional(),
        limit: z.number().int().min(1).max(100).default(25).optional(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ toolName, outcome, limit }) => {
      try {
        requireAdminRole(caller);
        const pageLimit = Math.min(Math.max(limit ?? 25, 1), 100);
        const { result: logs, source } = await runForTenant((db) =>
          db.query<AuditLogRecord>(LIST_AUDIT_LOGS_SQL, [
            caller.orgId,
            toolName ?? null,
            outcome ?? null,
            pageLimit,
          ]),
        );
        return {
          content: [
            {
              type: "text" as const,
              text:
                logs.length === 0
                  ? `No security audit entries found for ${caller.orgName}.`
                  : logs
                      .map(
                        (l) =>
                          `- [${l.createdAt}] ${l.toolName} by ${l.actorUserId} -> ${l.outcome} (${l.durationMs}ms): ${l.detailSummary}`,
                      )
                      .join("\n"),
            },
          ],
          structuredContent: { orgId: caller.orgId, connectionSource: source, logs },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "describe_inventory_schema",
    {
      title: "Describe 3NF inventory Postgres schema",
      description:
        "Read-only schema reference describing the normalized Neon tables (`suppliers`, `inventory_items`, `stock_movements`, `purchase_orders`, `purchase_order_lines`, `supplier_policy_passages`) under forced RLS.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const { result: cols } = await runForTenant((db) =>
          db.query<{ tableName: string; columnName: string; dataType: string }>(
            `SELECT table_name AS "tableName", column_name AS "columnName", data_type AS "dataType"
             FROM information_schema.columns
             WHERE table_schema = 'public'
               AND table_name IN (
                 'suppliers',
                 'inventory_items',
                 'stock_movements',
                 'purchase_orders',
                 'purchase_order_lines',
                 'supplier_policy_docs',
                 'supplier_policy_passages',
                 'inventory_imports',
                 'inventory_valuations'
               )
             ORDER BY table_name, ordinal_position`,
            [],
          ),
        );
        const summary = cols.map((c) => `${c.tableName}.${c.columnName}: ${c.dataType}`).join("\n");
        return {
          content: [{ type: "text" as const, text: summary || "No inventory tables found." }],
          structuredContent: { tables: cols },
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
