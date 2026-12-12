import { McpServer } from "@modelcontextprotocol/server";
import { registerSalesBriefPrompt } from "./prompts/sales-review.js";
import { registerTenantResources } from "./resources/orders.js";
import type { TenantContext } from "./tenant/context.js";
import {
  routeForTenant,
  type TenantDbEnv,
  type TenantRouterRunner,
} from "./tenant/router.js";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question.js";
import { registerCompanyTools } from "./tools/company.js";
import { registerCreateOrderTool } from "./tools/create-order.js";
import { registerDescribeSchemaTool } from "./tools/describe-schema.js";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary.js";
import { registerListOrdersTool } from "./tools/list-orders.js";
import { registerSearchTools } from "./tools/search.js";
import type { RunTenantDbFn } from "./tools/shared.js";

/**
 * Creates a stateless `McpServer` bound to one verified `TenantContext`.
 */
export function createServer(
  env: Env,
  ctx: TenantContext,
  runTenant?: TenantRouterRunner,
): McpServer {
  const executeForTenant: RunTenantDbFn = (fn) =>
    routeForTenant(ctx, env as unknown as TenantDbEnv, fn, runTenant);

  const server = new McpServer(
    {
      name: "learn-mcp-step-08",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom semantic search & sales server for ${ctx.userName} in "${ctx.orgName}" (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier}). Use \`search_sales_policy\` for rules (always cite documentId and line, or say policies don't cover it if abstained), \`find_products\` for catalog search by meaning or SKU, and \`add_policy_document\` (admins) to update policies.`,
    },
  );

  registerSearchTools(server, env, executeForTenant, ctx);
  registerListOrdersTool(server, executeForTenant, ctx);
  registerGetSalesSummaryTool(server, executeForTenant, ctx);
  registerCreateOrderTool(server, executeForTenant, ctx);
  registerDescribeSchemaTool(server, executeForTenant, ctx);
  registerAnswerBusinessQuestionTool(server, executeForTenant, ctx);
  registerCompanyTools(server, env, executeForTenant, ctx);

  registerTenantResources(server, executeForTenant, env.TENANT_SETTINGS, ctx);
  registerSalesBriefPrompt(server, ctx);

  return server;
}
