import { McpServer } from "@modelcontextprotocol/server";
import { enforceBillingOnServerTools } from "./billing/guard.js";
import { registerEventsProtocolHandlers } from "./events/events-handlers.js";
import { instrumentServerTools } from "./observability/telemetry.js";
import { registerSalesBriefPrompt } from "./prompts/sales-review.js";
import { registerTenantResources } from "./resources/orders.js";
import { registerUiResources } from "./resources/ui.js";
import { createBoundConfirmationCodec } from "./security/confirmation.js";
import { createStockroomSkillsExtension } from "./skills/source.js";
import { registerTasksProtocolHandlers } from "./tasks/tasks-handlers.js";
import type { TenantContext } from "./tenant/context.js";
import {
  routeForTenant,
  type TenantDbEnv,
  type TenantRouterRunner,
} from "./tenant/router.js";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question.js";
import { registerBillingTools } from "./tools/billing.js";
import { registerCancelOrderTool } from "./tools/cancel-order.js";
import { registerDashboardTools } from "./tools/dashboard.js";
import { registerCompanyTools } from "./tools/company.js";
import { registerCreateOrderTool } from "./tools/create-order.js";
import { registerDescribeSchemaTool } from "./tools/describe-schema.js";
import { registerDraftTools } from "./tools/draft.js";
import { registerEventTools } from "./tools/events.js";
import { registerGetSalesSummaryTool } from "./tools/get-sales-summary.js";
import { registerImportTools } from "./tools/imports.js";
import { registerListOrdersTool } from "./tools/list-orders.js";
import { registerOpenOrderFormTool } from "./tools/open-order-form.js";
import { registerPlaybookTools } from "./tools/playbook.js";
import { registerReportTools } from "./tools/reports.js";
import { registerSearchTools } from "./tools/search.js";
import { registerSecurityTools } from "./tools/security.js";
import type { RunTenantDbFn } from "./tools/shared.js";

export interface CreateServerOptions {
  runTenant?: TenantRouterRunner;
  onResourcesChanged?: () => Promise<void> | void;
}

/**
 * Creates a stateless `McpServer` bound to one verified `TenantContext`.
 * Exposes the MCP Tasks protocol (`tasks/get`, `tasks/result`, `tasks/cancel`,
 * `tasks/update`, `tasks/list`) + `TaskStatus` widget backed by the
 * `GenerateSalesReportWorkflow`, while preserving Step 13 fallback tools.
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

  const envName =
    (env as unknown as { ENV_NAME?: string }).ENV_NAME ?? "dev";
  const requestStateCodec = createBoundConfirmationCodec(env, ctx);
  const server = new McpServer(
    {
      name: "learn-mcp-step-20",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom MCP server (${envName}) for ${ctx.userName} in "${ctx.orgName}" (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier}). Destructive actions enforce confirmation; all tool calls emit structured JSON logs and spans without secrets or full PII.`,
      requestState: {
        verify: requestStateCodec.verify,
      },
    },
  );

  enforceBillingOnServerTools(server, env, ctx, executeForTenant);
  instrumentServerTools(server, ctx);

  const skillsExt = createStockroomSkillsExtension(ctx, executeForTenant);
  skillsExt.attach(server);

  registerEventsProtocolHandlers(server, env, ctx);
  registerTasksProtocolHandlers(
    server,
    env,
    executeForTenant,
    ctx,
    normalized.runTenant,
  );
  registerUiResources(server);

  registerListOrdersTool(server, executeForTenant, ctx);
  registerGetSalesSummaryTool(server, executeForTenant, ctx);
  registerDashboardTools(server, env, executeForTenant, ctx);
  registerBillingTools(server, env, executeForTenant, ctx);
  registerOpenOrderFormTool(server, executeForTenant, ctx);
  registerCreateOrderTool(server, env, executeForTenant, ctx);
  registerCancelOrderTool(server, env, executeForTenant, ctx);
  registerDraftTools(server, env, executeForTenant, ctx);
  registerImportTools(server, env, executeForTenant, ctx);
  registerReportTools(server, env, executeForTenant, ctx, normalized.runTenant);
  registerEventTools(server, env, executeForTenant, ctx);
  registerSearchTools(server, env, executeForTenant, ctx);
  registerSecurityTools(server, executeForTenant, ctx);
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
