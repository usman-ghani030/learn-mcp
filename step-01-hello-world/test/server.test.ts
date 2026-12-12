import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number | string | null;
  result?: {
    tools?: Array<{
      name: string;
      description?: string;
      annotations?: Record<string, unknown>;
    }>;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
    isError?: boolean;
  };
  error?: {
    code: number;
    message: string;
  };
}

async function callMcp(
  method: string,
  params: Record<string, unknown> = {},
  id: number | string = 1,
): Promise<{ status: number; payload: JsonRpcResponse }> {
  const response = await exports.default.fetch("http://localhost/mcp", {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
  });

  const contentType = response.headers.get("content-type") ?? "";
  const rawBody = await response.text();

  if (contentType.includes("application/json")) {
    return {
      status: response.status,
      payload: JSON.parse(rawBody) as JsonRpcResponse,
    };
  }

  // Streamable HTTP may return SSE (`data: {...}\n\n`); extract the JSON-RPC message matching `id`.
  const dataLines = rawBody
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line.length > 0);

  for (const line of dataLines) {
    const parsed = JSON.parse(line) as JsonRpcResponse;
    if (parsed.id === id) {
      return { status: response.status, payload: parsed };
    }
  }

  throw new Error(
    `Could not find JSON-RPC response for id=${String(id)} in ${contentType}: ${rawBody}`,
  );
}

describe("learn-mcp-step-01 remote MCP server", () => {
  it("responds to GET /health and returns 404 for unknown routes", async () => {
    const health = await exports.default.fetch("http://localhost/health");
    expect(health.status).toBe(200);
    await expect(health.json()).resolves.toEqual({
      ok: true,
      server: "learn-mcp-step-01",
      mcpEndpoint: "/mcp",
    });

    const missing = await exports.default.fetch("http://localhost/unknown");
    expect(missing.status).toBe(404);
  });

  it("lists both greet and get_time tools with readOnly annotations", async () => {
    const { status, payload } = await callMcp("tools/list");
    expect(status).toBe(200);
    expect(payload.error).toBeUndefined();

    const tools = payload.result?.tools ?? [];
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "get_time",
      "greet",
    ]);

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    }
  });

  it("returns structured and text greeting for greet", async () => {
    const { status, payload } = await callMcp("tools/call", {
      name: "greet",
      arguments: { name: "  Ayesha  " },
    });

    expect(status).toBe(200);
    expect(payload.result?.isError).not.toBe(true);
    expect(payload.result?.content?.[0]?.text).toContain("Ayesha");
    expect(payload.result?.structuredContent).toEqual({
      greeting: "Hello, Ayesha! Welcome to Stockroom's MCP server.",
      name: "Ayesha",
    });
  });

  it("returns formatted time for default UTC and a valid IANA timezone", async () => {
    const utcCall = await callMcp("tools/call", {
      name: "get_time",
      arguments: {},
    });
    expect(utcCall.status).toBe(200);
    expect(utcCall.payload.result?.isError).not.toBe(true);
    expect(utcCall.payload.result?.structuredContent?.timezone).toBe("UTC");

    const karachiCall = await callMcp("tools/call", {
      name: "get_time",
      arguments: { timezone: "Asia/Karachi" },
    });
    expect(karachiCall.status).toBe(200);
    expect(karachiCall.payload.result?.isError).not.toBe(true);
    expect(karachiCall.payload.result?.structuredContent?.timezone).toBe(
      "Asia/Karachi",
    );
    expect(karachiCall.payload.result?.content?.[0]?.text).toContain(
      "Asia/Karachi",
    );
  });

  it("returns a recoverable tool error for an invalid IANA timezone", async () => {
    const { status, payload } = await callMcp("tools/call", {
      name: "get_time",
      arguments: { timezone: "Invalid/City" },
    });

    expect(status).toBe(200);
    expect(payload.error).toBeUndefined();
    expect(payload.result?.isError).toBe(true);
    expect(payload.result?.content?.[0]?.text).toContain("Invalid IANA timezone");
  });

  it("rejects untrusted Origin headers on /mcp to prevent DNS rebinding", async () => {
    const response = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        Origin: "https://evil.example",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "origin-check",
        method: "tools/list",
        params: {},
      }),
    });

    expect(response.status).toBe(403);
  });

  it("supports legacy initialize requests as well as stateless calls", async () => {
    const { status, payload } = await callMcp("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "vitest-client", version: "0.1.0" },
    });

    expect(status).toBe(200);
    expect(payload.error).toBeUndefined();
    expect(payload.result).toBeDefined();
  });

  it("returns a validation error when greet receives a blank name", async () => {
    const { status, payload } = await callMcp("tools/call", {
      name: "greet",
      arguments: { name: "   " },
    });

    expect(status).toBe(200);
    expect(payload.result?.isError).toBe(true);
  });

  it("handles 20 concurrent greet calls without mixing caller names", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `Caller-${index + 1}`);

    const responses = await Promise.all(
      names.map((name, index) =>
        callMcp(
          "tools/call",
          {
            name: "greet",
            arguments: { name },
          },
          `concurrent-${index + 1}`,
        ),
      ),
    );

    responses.forEach(({ status, payload }, index) => {
      const expectedName = names[index];
      expect(status).toBe(200);
      expect(payload.error).toBeUndefined();
      expect(payload.result?.isError).not.toBe(true);
      expect(payload.result?.structuredContent).toEqual({
        greeting: `Hello, ${expectedName}! Welcome to Stockroom's MCP server.`,
        name: expectedName,
      });
      expect(payload.result?.content?.[0]?.text).toBe(
        `Hello, ${expectedName}! Welcome to Stockroom's MCP server.`,
      );
    });
  });
});
