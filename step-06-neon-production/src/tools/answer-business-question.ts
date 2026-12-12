import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { VerifiedCaller } from "../auth/better-auth.js";
import {
  BUSINESS_QUESTIONS,
  ORDER_STATUSES,
  runBusinessQuestion,
} from "../db/queries.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

/**
 * Registers `answer_business_question` inside `forTenant` backed by 10 fixed,
 * tenant-scoped, parameterized SQL queries.
 */
export function registerAnswerBusinessQuestionTool(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  caller: VerifiedCaller,
) {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer Stockroom sales question",
      description:
        "Answer one of 10 predefined Stockroom sales analytics questions using a fixed, parameterized PostgreSQL query inside a transaction-scoped RLS context. Never accepts raw SQL.",
      inputSchema: z.object({
        question: z
          .enum(BUSINESS_QUESTIONS)
          .describe(
            "Named question: revenue_by_customer, revenue_by_category, top_products, monthly_revenue, order_details, orders_by_status, customers_without_orders, products_never_ordered, price_drift_orders, or city_sales_breakdown.",
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum rows to return (1-50, default 20)."),
        status: z
          .enum(ORDER_STATUSES)
          .optional()
          .describe(
            "Optional order status filter used by `order_details` or `revenue_by_customer`.",
          ),
        orderId: z
          .string()
          .max(64)
          .optional()
          .describe("Optional order_id filter used by `order_details`."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        connectionSource: z.enum(["hyperdrive", "direct", "test"]),
        question: z.enum(BUSINESS_QUESTIONS),
        title: z.string(),
        description: z.string(),
        rowCount: z.number(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ question, limit, status, orderId }) => {
      try {
        const { result, source } = await runForTenant((db) =>
          runBusinessQuestion(db, caller.orgId, question, {
            limit: limit ?? 20,
            ...(status ? { status } : {}),
            ...(orderId ? { orderId } : {}),
          }),
        );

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
              text: `${result.title} for ${caller.orgName} (via ${source}): returned ${result.rowCount} row(s).`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
