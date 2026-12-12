import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

const GreetInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "Name must not be empty.")
    .max(100, "Name must be 100 characters or fewer.")
    .describe("The person's name to greet, e.g. 'Ayesha' or 'Bilal'."),
});

const GreetOutputSchema = z.object({
  greeting: z.string().describe("The friendly greeting message."),
  name: z.string().describe("The trimmed name that was greeted."),
});

/**
 * Registers the `greet` tool on a per-request McpServer instance.
 */
export function registerGreetTool(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet User",
      description:
        "Greet a person by name with a friendly Stockroom welcome message. Use this when the user asks to be greeted or wants a personalized greeting. Do NOT use this for date or time questions — use get_time instead.",
      inputSchema: GreetInputSchema,
      outputSchema: GreetOutputSchema,
      annotations: {
        title: "Greet User",
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ name }) => {
      const output = {
        greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.`,
        name,
      };

      return {
        content: [{ type: "text", text: output.greeting }],
        structuredContent: output,
      };
    },
  );
}
