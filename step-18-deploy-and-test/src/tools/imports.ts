import { requireScopes, type McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { DomainValidationError } from "../db/client.js";
import {
  createImportRecord,
  getImportStatusForUser,
  type ImportBatchMessage,
  type ImportQueueRow,
} from "../db/imports.js";
import { recordSecurityAudit } from "../security/audit.js";
import { enforceDestructiveConfirmation } from "../security/confirmation.js";
import {
  createTenantEnvelope,
  requireAdminRole,
  type TenantContext,
  type TenantEnvelope,
} from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

export const MAX_CSV_CHARS = 100_000;
export const MAX_CSV_ROWS = 500;
export const IMPORT_BATCH_SIZE = 50;

/**
 * Splits a single CSV line into unquoted/quoted cells (RFC-4180 minimal).
 */
function parseCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

/**
 * Validates CSV size, header (`customer_id,product_id,quantity[,order_date]`),
 * and line count, returning normalized queue row payloads keyed by 1-based CSV row index.
 */
export function parseOrderImportCsv(csvText: string): ImportQueueRow[] {
  if (csvText.length > MAX_CSV_CHARS) {
    throw new DomainValidationError(
      `CSV payload is ${csvText.length} characters, exceeding the ${MAX_CSV_CHARS}-character inline tool limit. Split the file into smaller chunks for now (direct R2 pre-signed uploads via MCP File Uploads will handle larger files later).`,
    );
  }

  const normalizedText = csvText.replace(/^\uFEFF/, "").trim();
  if (!normalizedText) {
    throw new DomainValidationError(
      "CSV text is empty. Include header `customer_id,product_id,quantity,order_date` and at least one data row.",
    );
  }

  const lines = normalizedText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    throw new DomainValidationError(
      "CSV must include a header row and at least one order row.",
    );
  }

  const header = parseCsvLine(lines[0]).map((h) => h.toLowerCase());
  const customerIdx = header.indexOf("customer_id");
  const productIdx = header.indexOf("product_id");
  const quantityIdx = header.indexOf("quantity");
  const dateIdx = header.indexOf("order_date");

  if (customerIdx === -1 || productIdx === -1 || quantityIdx === -1) {
    throw new DomainValidationError(
      "Invalid CSV header. Expected required columns `customer_id,product_id,quantity` and optional `order_date`.",
    );
  }

  const dataLines = lines.slice(1);
  if (dataLines.length > MAX_CSV_ROWS) {
    throw new DomainValidationError(
      `CSV contains ${dataLines.length} rows, exceeding the ${MAX_CSV_ROWS}-row limit per call. Split into chunks of <= ${MAX_CSV_ROWS} rows.`,
    );
  }

  return dataLines.map((line, idx) => {
    const cells = parseCsvLine(line);
    return {
      rowNumber: idx + 1,
      customerId: cells[customerIdx] ?? "",
      productId: cells[productIdx] ?? "",
      quantityRaw: cells[quantityIdx] ?? "",
      orderDateRaw: dateIdx >= 0 ? (cells[dateIdx] ?? "") : "",
    };
  });
}

/**
 * Registers Step 12 Cloudflare Queue-backed CSV import tools:
 * - `bulk_import_orders`: validates CSV header/limits, creates an `imports` row
 *   in Neon, enqueues batches of 50 rows with `createTenantEnvelope`, returns immediately.
 * - `get_import_status`: returns progress, failed rows with reasons, and completion
 *   flag strictly for the signed-in user's own imports in their company.
 */
export function registerImportTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import historical orders (CSV via Queue)",
      description:
        "Validate CSV order text (`customer_id,product_id,quantity,order_date`), create an import job in Neon, enqueue row batches (50/batch) onto Cloudflare Queues for background idempotent processing, and return the `importId` immediately. Max 100,000 chars and 500 rows per call.",
      inputSchema: z.object({
        csv: z
          .string()
          .min(10, "Provide CSV header and at least one row.")
          .max(MAX_CSV_CHARS + 500)
          .describe(
            "CSV text with header `customer_id,product_id,quantity,order_date` (`order_date` optional YYYY-MM-DD).",
          ),
        replacePendingOrders: z
          .boolean()
          .optional()
          .describe(
            "Admin-only destructive mode: flags import as replacing pending orders and requires confirmation phrase `REPLACE ORDERS`.",
          ),
        confirmationToken: z.string().min(10).max(4096).optional(),
        confirmationPhrase: z.string().min(1).max(128).optional(),
      }),
      scopeChallenge: requireScopes("sales:write"),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (
      { csv, replacePendingOrders, confirmationToken, confirmationPhrase },
      ctx,
    ) => {
      const started = Date.now();
      try {
        await enforceWriteRateLimit(env, caller, "bulk_import_orders");
        const rows = parseOrderImportCsv(csv);

        if (replacePendingOrders) {
          requireAdminRole(caller);
          const confirm = await enforceDestructiveConfirmation({
            env,
            caller,
            ctx,
            supportsElicitation: Boolean(
              server.server.getClientCapabilities()?.elicitation,
            ),
            toolName: "bulk_import_orders",
            actionArgs: { replacePendingOrders: true, rowCount: rows.length },
            expectedPhrase: "REPLACE ORDERS",
            summary: `Replace pending orders and queue ${rows.length} imported CSV row(s) for ${caller.orgName}.`,
            confirmationToken,
            confirmationPhrase,
          });
          if (!confirm.confirmed) {
            await recordSecurityAudit(runForTenant, caller, {
              toolName: "bulk_import_orders",
              outcome: "confirmation_required",
              durationMs: Date.now() - started,
              detailSummary: `Awaiting confirmation for replacePendingOrders import (${rows.length} rows).`,
            });
            return confirm.response;
          }
        }

        const importId = `imp_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;

        const created = await runForTenant((db) =>
          createImportRecord(
            db,
            caller.orgId,
            caller.userId,
            importId,
            rows.length,
          ),
        );

        const messages: Array<{
          body: TenantEnvelope<ImportBatchMessage>;
        }> = [];
        for (let offset = 0; offset < rows.length; offset += IMPORT_BATCH_SIZE) {
          const slice = rows.slice(offset, offset + IMPORT_BATCH_SIZE);
          const batchIndex = Math.floor(offset / IMPORT_BATCH_SIZE);
          messages.push({
            body: createTenantEnvelope(caller, {
              importId,
              batchIndex,
              rows: slice,
              requiredRole: replacePendingOrders ? "admin" : "member",
            }),
          });
        }

        if (!env.ORDER_IMPORTS_QUEUE) {
          throw new DomainValidationError(
            "ORDER_IMPORTS_QUEUE binding is not configured on this Worker.",
          );
        }

        await env.ORDER_IMPORTS_QUEUE.sendBatch(messages);

        const message = `Queued import ${importId} (${rows.length} row(s) in ${messages.length} background batch(es)). Poll \`get_import_status\` with importId "${importId}" to check progress and any failed rows.`;

        return {
          structuredContent: {
            orgId: caller.orgId,
            importId: created.result.importId,
            status: created.result.status,
            totalRows: created.result.totalRows,
            batchCount: messages.length,
            message,
          },
          content: [{ type: "text" as const, text: message }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get bulk order import status",
      description:
        "Check progress, completed vs failed row counts, per-row failure reasons (up to 20 sample errors), and completion status for a CSV order import started by the signed-in user.",
      inputSchema: z.object({
        importId: z
          .string()
          .min(4)
          .max(64)
          .describe("Import ID returned by `bulk_import_orders`."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        importId: z.string(),
        status: z.enum([
          "queued",
          "processing",
          "completed",
          "completed_with_errors",
          "refused",
        ]),
        finished: z.boolean(),
        totalRows: z.number(),
        rowsDone: z.number(),
        rowsFailed: z.number(),
        refusalReason: z.string().nullable(),
        failures: z.array(
          z.object({
            rowNumber: z.number(),
            errorReason: z.string(),
          }),
        ),
        truncatedFailuresCount: z.number(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ importId }) => {
      try {
        const { result } = await runForTenant((db) =>
          getImportStatusForUser(db, caller.orgId, importId, caller.userId, 20),
        );

        if (!result.record) {
          throw new DomainValidationError(
            `Import '${importId}' was not found for your account in ${caller.orgName}.`,
          );
        }

        const rec = result.record;
        const finished =
          rec.status === "completed" ||
          rec.status === "completed_with_errors" ||
          rec.status === "refused";
        const truncatedFailuresCount = Math.max(
          0,
          rec.rowsFailed - result.failures.length,
        );

        const lines = [
          `Import ${rec.importId} [${rec.status}] (${finished ? "finished" : "in progress"}): ${rec.rowsDone}/${rec.totalRows} succeeded, ${rec.rowsFailed} failed.`,
        ];
        if (rec.refusalReason) {
          lines.push(`Refusal reason: ${rec.refusalReason}`);
        }
        for (const f of result.failures) {
          lines.push(`- Row ${f.rowNumber}: ${f.errorReason}`);
        }
        if (truncatedFailuresCount > 0) {
          lines.push(
            `...and ${truncatedFailuresCount} additional failed row(s) omitted to keep the response concise.`,
          );
        }

        return {
          structuredContent: {
            orgId: caller.orgId,
            importId: rec.importId,
            status: rec.status,
            finished,
            totalRows: rec.totalRows,
            rowsDone: rec.rowsDone,
            rowsFailed: rec.rowsFailed,
            refusalReason: rec.refusalReason ?? null,
            failures: result.failures,
            truncatedFailuresCount,
          },
          content: [{ type: "text" as const, text: lines.join("\n") }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
