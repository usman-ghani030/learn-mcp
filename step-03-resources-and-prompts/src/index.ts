import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server.js";

/**
 * Created once at module scope so its in-memory `subscriptions/listen` router
 * tracks open listeners on this Worker instance and `mcpHandler.notify.resourcesChanged()`
 * can publish `notifications/resources/list_changed` when notes are created or deleted.
 */
const mcpHandler = createMcpHandler(
  () => createServer(env, () => mcpHandler.notify.resourcesChanged()),
  {
    route: "/mcp",
  },
);

export default {
  async fetch(
    request: Request,
    workerEnv: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        server: "learn-mcp-step-03",
        mcpEndpoint: "/mcp",
      });
    }

    return mcpHandler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
