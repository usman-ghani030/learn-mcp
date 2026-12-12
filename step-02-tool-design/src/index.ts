import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server.js";

/**
 * Created once at module level because it holds no request state.
 * For every `/mcp` request, it calls `createServer(env)` to build an isolated
 * McpServer bound to the `NOTES` Workers KV namespace.
 */
const mcpHandler = createMcpHandler(() => createServer(env), {
  route: "/mcp",
});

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
        server: "learn-mcp-step-02",
        mcpEndpoint: "/mcp",
      });
    }

    return mcpHandler(request, workerEnv, ctx);
  },
} satisfies ExportedHandler<Env>;
