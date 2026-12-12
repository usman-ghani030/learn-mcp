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
import { registerDraftTools } from "./tools/draft.js";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary.js";
import { registerImportTools } from "./tools/imports.js";
import { registerListOrdersTool } from "./tools/list-orders.js";
import { registerOpenOrderFormTool } from "./tools/open-order-form.js";
import { registerPlaybookTools } from "./tools/playbook.js";
import { registerReportTools } from "./tools/reports.js";
import { registerSearchTools } from "./tools/search.js";
import type { RunTenantDbFn } from "./tools/shared.js";

export interface CreateServerOptions {
  runTenant?: TenantRouterRunner;
  onResourcesChanged?: () => Promise<void> | void;
}

/**
 * Creates a stateless `McpServer` bound to one verified `TenantContext`.
 * Adds Step 13 Cloudflare Workflows tools (`start_sales_report`,
 * `get_report_status`, `approve_report`) alongside Queues, Durable Objects,
 * Skills over MCP, and React MCP Apps widgets.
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
      name: "learn-mcp-step-13",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom Workflows, Queues, Durable Objects, Skills, Generative UI & Sales MCP server for ${ctx.userName} in "${ctx.orgName}" (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier}). Use \`start_sales_report\`, \`get_report_status\`, and \`approve_report\` (admin) for durable year-end sales reporting; \`bulk_import_orders\` / \`get_import_status\` for CSV queue imports; and \`add_to_draft\` / \`view_draft\` / \`submit_draft\` for drafts.`,
    },
  );

  const skillsExt = createStockroomSkillsExtension(ctx, executeForTenant);
  skillsExt.attach(server);

  registerUiResources(server);

  registerListOrdersTool(server, executeForTenant, ctx);
  registerGetSalesSummaryTool(server, executeForTenant, ctx);
  registerOpenOrderFormTool(server, executeForTenant, ctx);
  registerCreateOrderTool(server, env, executeForTenant, ctx);
  registerDraftTools(server, env, executeForTenant, ctx);
  registerImportTools(server, env, executeForTenant, ctx);
  registerReportTools(server, env, executeForTenant, ctx);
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
    env,
    executeForTenant,
    ctx,
    normalized.onResourcesChanged,
  );

  registerTenantResources(server, executeForTenant, env.TENANT_SETTINGS, ctx);
  registerSalesBriefPrompt(server, ctx);

  return server;
}
