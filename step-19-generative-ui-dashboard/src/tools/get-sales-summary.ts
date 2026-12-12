import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { SALES_CHART_URI } from "../resources/ui.js";
import type { TenantContext } from "../tenant/context.js";
import { getSalesSummary, SUMMARY_GROUP_BY } from "../db/queries.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Registers `get_sales_summary`: compact aggregated revenue summaries by
 * month, product, or customer inside the verified caller's RLS transaction.
 */
export function registerGetSalesSummaryTool(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  caller: TenantContext,
) {
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Sales revenue summary (Sales Chart widget)",
      description:
        "Summarize non-cancelled Stockroom sales revenue and render an interactive Sales Chart widget (`ui://stockroom/sales-chart.html`) grouped by `month`, `product`, or `customer` (limit 1-50 buckets, default 12; amounts in company currency minor units). Use `monthly-sales-review` skill for multi-step executive reviews.",
      inputSchema: z.object({
        groupBy: z
          .enum(SUMMARY_GROUP_BY)
          .default("month")
          .describe("Grouping dimension: 'month', 'product', or 'customer'."),
        fromDate: z
          .string()
          .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
          .optional()
          .describe("Inclusive start date (YYYY-MM-DD)."),
        toDate: z
          .string()
          .regex(DATE_PATTERN, "Use YYYY-MM-DD date format")
          .optional()
          .describe("Inclusive end date (YYYY-MM-DD)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum grouped buckets to return (1-50, default 12)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        connectionSource: z.string(),
        groupBy: z.enum(SUMMARY_GROUP_BY),
        totals: z.object({
          orderCount: z.number(),
          totalUnits: z.number(),
          revenueCents: z.number(),
        }),
        buckets: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: SALES_CHART_URI,
        },
      },
    },
    async ({ groupBy, fromDate, toDate, limit }) => {
      try {
        const { result, source } = await runForTenant((db) =>
          getSalesSummary(db, caller.orgId, {
            groupBy,
            limit: limit ?? 12,
            ...(fromDate ? { fromDate } : {}),
            ...(toDate ? { toDate } : {}),
          }),
        );

        const bucketLines = result.buckets.map((b) => {
          const label = String(b.label ?? b.group_key ?? "unknown");
          const orders = Number(b.order_count ?? 0);
          const units = Number(b.total_units ?? 0);
          const rev = Number(b.revenue_cents ?? 0);
          return `- ${label}: ${orders} order(s), ${units} units, $${(rev / 100).toFixed(2)}`;
        });

        return {
          structuredContent: {
            orgId: caller.orgId,
            orgName: caller.orgName,
            connectionSource: source,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text: [
                `${caller.orgName} sales summary by ${result.groupBy} (${source}): ${result.totals.orderCount} non-cancelled order(s), ${result.totals.totalUnits} units, $${(result.totals.revenueCents / 100).toFixed(2)}.`,
                ...bucketLines,
              ].join("\n"),
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
