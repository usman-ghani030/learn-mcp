import fs from "node:fs";
import path from "node:path";

interface EvalPrompt {
  id: string;
  category: string;
  mode: "choice_only" | "mcp_read_only" | "manual_widget";
  prompt: string;
  expectedTool: string;
  expectedWidget: string | null;
  expectedArgKeys: string[];
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

function loadEnvVar(name: string): string | undefined {
  if (process.env[name]?.trim()) {
    return process.env[name]!.trim();
  }
  const devVarsPath = path.resolve(import.meta.dirname, "../.dev.vars");
  if (!fs.existsSync(devVarsPath)) return undefined;
  for (const line of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line.trim());
    if (m && m[1] === name && m[2].trim()) {
      return m[2].trim();
    }
  }
  return undefined;
}

async function fetchStagingTools(
  mcpUrl: string,
  bearerToken?: string,
): Promise<ListedTool[]> {
  if (!bearerToken) {
    throw new Error("MCP_EVAL_BEARER_TOKEN not set for live tools/list.");
  }
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${bearerToken}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  if (!res.ok) {
    throw new Error(`Staging tools/list failed with HTTP ${res.status}`);
  }
  const body = (await res.json()) as { result?: { tools?: ListedTool[] } };
  return body.result?.tools ?? [];
}

async function callClaudeChoiceOnly(
  apiKey: string,
  model: string,
  tools: ListedTool[],
  prompt: string,
): Promise<{ toolName: string | null; input: Record<string, unknown> }> {
  const anthropicTools = tools.map((t) => ({
    name: t.name,
    description: t.description ?? "",
    input_schema: t.inputSchema ?? { type: "object", properties: {} },
  }));

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 512,
      system:
        "You are testing MCP tool selection for Stockroom. Pick the single best tool for the user's request based purely on tool descriptions.",
      tools: anthropicTools,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Claude API ${res.status}: ${errText.slice(0, 200)}`);
  }

  const data = (await res.json()) as {
    content?: Array<{ type: string; name?: string; input?: Record<string, unknown> }>;
  };
  const toolUse = (data.content ?? []).find((b) => b.type === "tool_use");
  return {
    toolName: toolUse?.name ?? null,
    input: toolUse?.input ?? {},
  };
}

async function callClaudeWithMcpConnector(
  apiKey: string,
  model: string,
  mcpUrl: string,
  bearerToken: string,
  prompt: string,
): Promise<{ ok: boolean; detail: string }> {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "mcp-client-2025-11-20",
    },
    body: JSON.stringify({
      model,
      max_tokens: 512,
      mcp_servers: [
        {
          type: "url",
          url: mcpUrl,
          name: "stockroom-staging",
          authorization_token: bearerToken,
        },
      ],
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    return { ok: false, detail: `HTTP ${res.status}: ${text.slice(0, 140)}` };
  }

  const data = (await res.json()) as {
    content?: Array<{ type: string; name?: string; text?: string }>;
  };
  const toolCalls = (data.content ?? [])
    .filter((b) => b.type === "mcp_tool_use" || b.type === "tool_use")
    .map((b) => b.name)
    .filter(Boolean);
  return {
    ok: true,
    detail: toolCalls.length > 0 ? toolCalls.join(", ") : "responded cleanly",
  };
}

async function main() {
  const promptsPath = path.resolve(import.meta.dirname, "prompts.json");
  const prompts = JSON.parse(
    fs.readFileSync(promptsPath, "utf8"),
  ) as EvalPrompt[];

  const apiKey = loadEnvVar("ANTHROPIC_API_KEY");
  const bearerToken = loadEnvVar("MCP_EVAL_BEARER_TOKEN");
  const explicitStagingMcp = loadEnvVar("STAGING_MCP_URL");
  const baseUrl = (
    loadEnvVar("BETTER_AUTH_URL") ??
    "https://learn-mcp-step-18.otc-usman.workers.dev"
  ).replace(/\/+$/, "");
  const mcpUrl = explicitStagingMcp
    ? explicitStagingMcp.replace(/\/+$/, "")
    : `${baseUrl}/mcp`;
  const model = loadEnvVar("EVAL_MODEL") ?? "claude-sonnet-4-6";
  const minPassRate = Number(loadEnvVar("EVAL_MIN_PASS_RATE") ?? "0.9");

  console.log(`Loaded ${prompts.length} eval prompts (target: ${mcpUrl}).`);

  if (!apiKey) {
    console.log(
      "ANTHROPIC_API_KEY is not set in .dev.vars/env. Automated API calls skipped; record your 30-prompt manual pass across claude.ai, Claude Desktop, and ChatGPT inside evals/results.md (Quratulain Zero-Cost AI Workflow).",
    );
    return;
  }

  const tools = await fetchStagingTools(mcpUrl, bearerToken);
  console.log(`Fetched ${tools.length} tool definitions from ${mcpUrl}.`);

  const rows: Array<{
    id: string;
    expected: string;
    choiceResult: string;
    mcpResult: string;
  }> = [];

  for (const item of prompts) {
    const choice = await callClaudeChoiceOnly(apiKey, model, tools, item.prompt);
    const argsOk = item.expectedArgKeys.every((k) => k in choice.input);
    const choicePass = choice.toolName === item.expectedTool && argsOk;

    let mcpResult = "skipped (write/manual)";
    if (item.mode === "mcp_read_only" && bearerToken) {
      const live = await callClaudeWithMcpConnector(
        apiKey,
        model,
        mcpUrl,
        bearerToken,
        item.prompt,
      );
      mcpResult = live.ok ? `PASS (${live.detail})` : `FAIL (${live.detail})`;
    }

    rows.push({
      id: item.id,
      expected: item.expectedTool,
      choiceResult: choicePass
        ? `PASS (${choice.toolName})`
        : `FAIL (got ${choice.toolName ?? "none"})`,
      mcpResult,
    });
  }

  const passCount = rows.filter((r) => r.choiceResult.startsWith("PASS")).length;
  const passRate = rows.length > 0 ? passCount / rows.length : 0;
  console.log(
    `Choice-only eval score: ${passCount}/${rows.length} (${(passRate * 100).toFixed(1)}%, min ${(minPassRate * 100).toFixed(0)}%)`,
  );
  for (const r of rows) {
    console.log(`${r.id} | ${r.expected} | ${r.choiceResult} | ${r.mcpResult}`);
  }
  if (passRate < minPassRate) {
    console.error(
      `BLOCKED: Staging eval pass rate ${(passRate * 100).toFixed(1)}% is below required threshold ${(minPassRate * 100).toFixed(0)}%.`,
    );
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("Eval runner failed:", err);
  process.exit(1);
});
