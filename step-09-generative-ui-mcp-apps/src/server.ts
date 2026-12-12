import { McpServer } from "@modelcontextprotocol/server";
import { registerSalesBriefPrompt } from "./prompts/sales-review.js";
import { registerTenantResources } from "./resources/orders.js";
import { registerUiResources } from "./resources/ui.js";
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
import { registerOpenOrderFormTool } from "./tools/open-order-form.js";
import { registerSearchTools } from "./tools/search.js";
import type { RunTenantDbFn } from "./tools/shared.js";

/**
 * Creates a stateless `McpServer` bound to one verified `TenantContext`,
 * registering the 3 React MCP App UI resources (`ui://stockroom/*.html`) and
 * linking `list_orders`, `get_sales_summary`, `open_order_form`, and `create_order`.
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
      name: "learn-mcp-step-09",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom Generative UI & Sales MCP server for ${ctx.userName} in "${ctx.orgName}" (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier}). Choose the right screen for the user's request: \`list_orders\` shows the Orders Table widget, \`get_sales_summary\` shows the Sales Chart widget, and \`open_order_form\` / \`create_order\` shows the interactive Order Entry Form & Receipt widget.`,
    },
  );

  registerUiResources(server);

  registerListOrdersTool(server, executeForTenant, ctx);
  registerGetSalesSummaryTool(server, executeForTenant, ctx);
  registerOpenOrderFormTool(server, executeForTenant, ctx);
  registerCreateOrderTool(server, executeForTenant, ctx);
  registerSearchTools(server, env, executeForTenant, ctx);
  registerDescribeSchemaTool(server, executeForTenant, ctx);
  registerAnswerBusinessQuestionTool(server, executeForTenant, ctx);
  registerCompanyTools(server, env, executeForTenant, ctx);

  registerTenantResources(server, executeForTenant, env.TENANT_SETTINGS, ctx);
  registerSalesBriefPrompt(server, ctx);

  return server;
}
