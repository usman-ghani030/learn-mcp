import { McpServer } from "@modelcontextprotocol/server";
import { instrumentServerTools } from "./observability/telemetry.js";
import { registerInventoryResourcesAndPrompts } from "./resources/inventory.js";
import { registerUiResources } from "./resources/ui.js";
import { createBoundConfirmationCodec } from "./security/confirmation.js";
import { registerInventorySkills } from "./skills/inventory-skills.js";
import type { TenantContext } from "./tenant/context.js";
import {
  routeForTenant,
  type TenantDbEnv,
  type TenantRouterRunner,
} from "./tenant/router.js";
import { registerInventoryExtrasTools } from "./tools/extras.js";
import { registerInventoryCoreTools } from "./tools/inventory.js";
import { registerPurchaseOrderTools } from "./tools/po.js";
import type { RunTenantDbFn } from "./tools/shared.js";

export interface CreateServerOptions {
  runTenant?: TenantRouterRunner;
}

/**
 * Creates a stateless `McpServer` for **Stockroom Inventory** (`learn-mcp-step-21`)
 * bound strictly to one verified `TenantContext` (`orgId`, `userId`, `role`, `tier`).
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
      name: "learn-mcp-step-21",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom Inventory MCP server (${envName}) for ${ctx.userName} in "${ctx.orgName}" (${ctx.orgId}, role: ${ctx.role}, tier: ${ctx.tier}). Choose intent-driven MCP App widgets for overviews, stock tables, reorder drafts, and purchase orders; enforce confirmation on large write-offs and PO cancellations; emit redacted structured telemetry.`,
      requestState: {
        verify: requestStateCodec.verify,
      },
    },
  );

  instrumentServerTools(server, ctx);

  registerUiResources(server);
  registerInventorySkills(server, ctx);
  registerInventoryResourcesAndPrompts(server, executeForTenant, ctx);

  registerInventoryCoreTools(server, env, executeForTenant, ctx);
  registerPurchaseOrderTools(server, env, executeForTenant, ctx);
  registerInventoryExtrasTools(server, env, executeForTenant, ctx);

  return server;
}
