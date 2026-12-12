import { McpServer } from "@modelcontextprotocol/server";
import type { VerifiedCaller } from "./auth/better-auth.js";
import { withPgClient } from "./db/client.js";
import { registerAnswerBusinessQuestionTool } from "./tools/answer-business-question.js";
import { registerCompareDesignsTool } from "./tools/compare-designs.js";
import { registerDescribeSchemaTool, type RunDbFn } from "./tools/describe-schema.js";

/**
 * Creates a fresh stateless McpServer instance bound to one verified caller.
 * Every sales query uses `caller.orgId` from the verified token + live D1
 * membership check, never from tool arguments, and never accepts raw SQL.
 */
export function createServer(
  env: Env,
  caller: VerifiedCaller,
  runDb?: RunDbFn,
): McpServer {
  const executeDb: RunDbFn =
    runDb ?? ((fn) => withPgClient(env.DATABASE_URL, fn));

  const server = new McpServer(
    {
      name: "learn-mcp-step-05",
      version: "0.1.0",
    },
    {
      instructions: `Stockroom relational sales analytics server for ${caller.userName} (${caller.orgName}, role: ${caller.role}). Use \`describe_schema\` to inspect the normalized schema, \`answer_business_question\` for one of 10 predefined sales queries scoped to your company, and \`compare_designs\` to see how 3NF prevents flat-table anomalies.`,
    },
  );

  registerDescribeSchemaTool(server, executeDb, caller);
  registerAnswerBusinessQuestionTool(server, executeDb, caller);
  registerCompareDesignsTool(server, executeDb, caller);

  return server;
}
