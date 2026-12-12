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
import { registerSearchTools } from "./tools/search.js";
import type { RunTenantDbFn } from "./tools/shared.js";

export interface CreateServerOptions {
  runTenant?: TenantRouterRunner;
  onResourcesChanged?: () => Promise<void> | void;
}

/**
 * Creates a stateless `McpServer` bound to one verified `TenantContext`.
 * Adds Step 12 `bulk_import_orders` + `get_import_status` backed by Cloudflare
 * Queues alongside Durable Objects (`UserState`), Skills over MCP, and React UIs.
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
      name: "learn-mcp-step-12",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom Queues, Durable Objects, Skills, Generative UI & Sales MCP server for ${ctx.userName} in "${ctx.orgName}" (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier}). Use \`bulk_import_orders\` for background CSV order imports and \`get_import_status\` to check progress and failed rows. Use \`add_to_draft\` / \`view_draft\` / \`submit_draft\` for multi-turn drafts, and \`monthly-sales-review\` / \`company-playbook\` skills for monthly sales reviews.`,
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
