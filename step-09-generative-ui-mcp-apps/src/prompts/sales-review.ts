import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { TenantContext } from "../tenant/context.js";

/**
 * Registers `company_sales_brief`: a tenant-scoped prompt grounded in `ctx.orgName`
 * with zero company-switching inputs.
 */
export function registerSalesBriefPrompt(
  server: McpServer,
  ctx: TenantContext,
) {
  server.registerPrompt(
    "company_sales_brief",
    {
      title: "Stockroom weekly sales brief",
      description: `Prepare an executive sales brief strictly for ${ctx.orgName} without mixing outside tenant context.`,
      argsSchema: {
        focus: z
          .enum(["revenue", "customers", "products"])
          .optional()
          .describe("Focus area for the brief: revenue, customers, or products."),
      },
    },
    ({ focus }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Summarize Stockroom sales performance strictly for "${ctx.orgName}" (${ctx.orgId}) focusing on ${focus ?? "revenue"}. Call \`get_sales_summary\`, \`get_company_settings\` (for currency formatting), and \`list_orders\` before answering.`,
          },
        },
      ],
    }),
  );
}
