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
import type { RunTenantDbFn } from "./tools/shared.js";

/**
 * Creates a fresh stateless `McpServer` scoped to one verified `TenantContext`.
 * Every tool, resource, and prompt receives `ctx` resolved once from the JWT +
 * live D1 membership check; no tool accepts an `org_id` or `user_id` input.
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
      name: "learn-mcp-step-07",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom multi-tenant MCP server for ${ctx.userName} in "${ctx.orgName}" (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier}). Never attempt to query another company's IDs; use \`list_my_companies\` to inspect memberships.`,
    },
  );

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
