import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { VerifiedCaller } from "../auth/better-auth.js";
import { compareDesigns } from "../db/queries.js";
import { formatToolError, type RunDbFn } from "./describe-schema.js";

/**
 * Registers the `compare_designs` read-only tool comparing `staging.flat_sales`
 * against the normalized 3NF `public.*` schema for the caller's company.
 */
export function registerCompareDesignsTool(
  server: McpServer,
  runDb: RunDbFn,
  caller: VerifiedCaller,
) {
  server.registerTool(
    "compare_designs",
    {
      title: "Compare flat vs 3NF schema designs",
      description:
        "Compare Stockroom's legacy `staging.flat_sales` spreadsheet table against the normalized 3NF `public.*` tables for the signed-in company. Shows 1NF multi-value cell violations (`products_raw`), update anomalies (e.g., why the old spreadsheet stored two different cities for the same customer), and how normalized tables prevent insert and delete anomalies.",
      inputSchema: z.object({
        focus: z
          .enum(["all", "1nf", "anomalies", "counts"])
          .optional()
          .describe(
            "Aspect to focus on: 'all' (default), '1nf', 'anomalies', or 'counts'.",
          ),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        focus: z.enum(["all", "1nf", "anomalies", "counts"]),
        rowCounts: z.object({
          flatSalesRows: z.number(),
          categories: z.number(),
          customers: z.number(),
          products: z.number(),
          orders: z.number(),
          orderItems: z.number(),
        }),
        firstNormalFormExample: z.array(
          z.object({
            orderId: z.string(),
            customerName: z.string(),
            productsRaw: z.string().nullable(),
            normalizedLineCount: z.number(),
          }),
        ),
        updateAnomalyEvidence: z.array(
          z.object({
            customerId: z.string(),
            customerName: z.string(),
            flatRowCount: z.number(),
            distinctFlatCities: z.array(z.string()),
            normalizedRowCount: z.number(),
            normalizedCity: z.string().nullable(),
          }),
        ),
        insertAndDeleteProtection: z.object({
          customersWithoutOrdersInNormalized: z.number(),
          productsWithoutOrdersInNormalized: z.number(),
          cancelledOrdersPreserved: z.number(),
        }),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ focus }) => {
      try {
        const selectedFocus = focus ?? "all";
        const result = await runDb((db) =>
          compareDesigns(db, caller.orgId, selectedFocus),
        );

        const cityDrift = result.updateAnomalyEvidence.filter(
          (row) => row.distinctFlatCities.length > 1,
        );

        const textSummary =
          result.rowCounts.flatSalesRows === 0 && result.rowCounts.customers === 0
            ? `No staging or normalized rows found for company ${caller.orgId}. Run \`npm run db:seed -- --org-id ${caller.orgId}\` first.`
            : [
                `Design comparison (${selectedFocus}) for ${caller.orgName}:`,
                `- Flat rows: ${result.rowCounts.flatSalesRows}; Normalized: ${result.rowCounts.customers} customers, ${result.rowCounts.products} products, ${result.rowCounts.orders} orders, ${result.rowCounts.orderItems} order_items.`,
                `- 1NF multi-value examples: ${result.firstNormalFormExample.length} flat order(s) packed multiple products in \`products_raw\`.`,
                `- Update anomaly: ${cityDrift.length} customer(s) have conflicting cities across repeated flat rows vs 1 single source-of-truth row in \`public.customers\`.`,
                `- Insert/delete protection: ${result.insertAndDeleteProtection.customersWithoutOrdersInNormalized} customer(s) without orders and ${result.insertAndDeleteProtection.productsWithoutOrdersInNormalized} unordered product(s) exist cleanly without fake NULL orders.`,
              ].join("\n");

        return {
          structuredContent: result,
          content: [{ type: "text" as const, text: textSummary }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
