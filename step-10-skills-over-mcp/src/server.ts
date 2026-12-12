import { McpServer } from "@modelcontextprotocol/server";
import { registerSalesBriefPrompt } from "./prompts/sales-review.js";
import { registerTenantResources } from "./resources/orders.js";
import { registerUiResources } from "./resources/ui.js";
import { createStockroomSkillsExtension } from "./skills/source.js";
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
import { registerPlaybookTools } from "./tools/playbook.js";
import { registerSearchTools } from "./tools/search.js";
import type { RunTenantDbFn } from "./tools/shared.js";

export interface CreateServerOptions {
  runTenant?: TenantRouterRunner;
  onResourcesChanged?: () => Promise<void> | void;
}

/**
 * Creates a stateless `McpServer` bound to one verified `TenantContext`.
 * Attaches the MCP Skills extension (`monthly-sales-review` + per-company
 * `company-playbook` with `cacheScope: "private"`) before returning so capabilities
 * and `skills/list` + `skills/get` + `resources/read` handlers are active before
 * transport connection.
 */
export function createServer(
  env: Env,
  ctx: TenantContext,
  options: CreateServerOptions | TenantRouterRunner = {},
): McpServer {
  const normalized: CreateServerOptions =
    typeof options === "function" ? { runTenant: options } : options;

  const executeForTenant: RunTenantDbFn = (fn) =>
    routeForTenant(
      ctx,
      env as unknown as TenantDbEnv,
      fn,
      normalized.runTenant,
    );

  const server = new McpServer(
    {
      name: "learn-mcp-step-10",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom Skills, Generative UI & Sales MCP server for ${ctx.userName} in "${ctx.orgName}" (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier}). Check the \`monthly-sales-review\` and \`company-playbook\` skills when running multi-step reviews or applying company targets and rules. Choose widgets intentionally: \`list_orders\` (Orders Table), \`get_sales_summary\` (Sales Chart), and \`open_order_form\` / \`create_order\` (Order Entry Form & Receipt).`,
    },
  );

  // Attach MCP Skills extension before transport connection.
  const skillsExt = createStockroomSkillsExtension(ctx, executeForTenant);
  skillsExt.attach(server);

  registerUiResources(server);

  registerListOrdersTool(server, executeForTenant, ctx);
  registerGetSalesSummaryTool(server, executeForTenant, ctx);
  registerOpenOrderFormTool(server, executeForTenant, ctx);
  registerCreateOrderTool(server, executeForTenant, ctx);
  registerSearchTools(server, env, executeForTenant, ctx);
  registerDescribeSchemaTool(server, executeForTenant, ctx);
  registerAnswerBusinessQuestionTool(server, executeForTenant, ctx);
  registerCompanyTools(
    server,
    env,
    executeForTenant,
    ctx,
    normalized.onResourcesChanged,
  );
  registerPlaybookTools(
    server,
    executeForTenant,
    ctx,
    normalized.onResourcesChanged,
  );

  registerTenantResources(server, executeForTenant, env.TENANT_SETTINGS, ctx);
  registerSalesBriefPrompt(server, ctx);

  return server;
}
