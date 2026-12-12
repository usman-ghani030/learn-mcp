import { McpServer } from "@modelcontextprotocol/server";
import { registerGetTimeTool } from "./tools/get-time.js";
import { registerGreetTool } from "./tools/greet.js";

/**
 * Creates a fresh stateless McpServer instance for a single HTTP request.
 *
 * Why a factory per request:
 * Under Cloudflare Workers and the 2026-07-28 MCP spec, each incoming request is
 * self-contained and isolates can handle concurrent requests. Creating a new
 * McpServer per request guarantees request state never leaks across callers.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-01",
      version: "0.1.0",
    },
    {
      instructions:
        "Stockroom's starter remote MCP server. Use `greet` to welcome a user by name and `get_time` to check the current date and time in UTC or a requested IANA timezone.",
    },
  );

  registerGreetTool(server);
  registerGetTimeTool(server);

  return server;
}
