import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server.js";

/**
 * Created once at module scope because it holds no request state.
 * For every request to `/mcp`, it invokes `createServer()` to build an
 * isolated McpServer instance and tears it down when the response completes.
 */
const mcpHandler = createMcpHandler(() => createServer(), {
  route: "/mcp",
});

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return Response.json({
        ok: true,
        server: "learn-mcp-step-01",
        mcpEndpoint: "/mcp",
      });
    }

    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
