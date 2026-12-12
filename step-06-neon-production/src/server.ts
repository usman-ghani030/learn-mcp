import { McpServer } from "@modelcontextprotocol/server";
import type { VerifiedCaller } from "./auth/better-auth.js";
import { forTenant, type TenantRunner } from "./db/client.js";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question.js";
import { registerCreateOrderTool } from "./tools/create-order.js";
import { registerDescribeSchemaTool } from "./tools/describe-schema.js";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary.js";
import { registerListOrdersTool } from "./tools/list-orders.js";
import type { RunTenantDbFn } from "./tools/shared.js";

/**
 * Creates a fresh stateless `McpServer` bound to one verified caller. Every tool
 * executes inside `forTenant` so `app.tenant_id` is set per transaction from the
 * verified token only, and every query additionally filters `org_id = $1`.
 */
export function createServer(
  env: Env,
  caller: VerifiedCaller,
  runTenant?: TenantRunner,
): McpServer {
  const executeForTenant: RunTenantDbFn = (fn) =>
    forTenant({ env, orgId: caller.orgId, runTenant }, fn);

  const server = new McpServer(
    {
      name: "learn-mcp-step-06",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom production sales server for ${caller.userName} (${caller.orgName}, role: ${caller.role}). Use \`list_orders\` for cursor-paged order lookup, \`get_sales_summary\` for concise revenue totals, \`create_order\` to atomically record a new order, \`describe_schema\` to inspect tables and keys, and \`answer_business_question\` for named analytics queries.`,
    },
  );

  registerListOrdersTool(server, executeForTenant, caller);
  registerGetSalesSummaryTool(server, executeForTenant, caller);
  registerCreateOrderTool(server, executeForTenant, caller);
  registerDescribeSchemaTool(server, executeForTenant, caller);
  registerAnswerBusinessQuestionTool(server, executeForTenant, caller);

  return server;
}
