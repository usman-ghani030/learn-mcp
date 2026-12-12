import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { VerifiedCaller } from "../auth/better-auth.js";
import { describeSchema } from "../db/queries.js";
import { formatToolError, type RunTenantDbFn } from "./shared.js";

/**
 * Registers `describe_schema` using `forTenant` against the production `public`
 * schema (least-privilege `mcp_connector` has no access to `staging`).
 */
export function registerDescribeSchemaTool(
  server: McpServer,
  runForTenant: RunTenantDbFn,
  caller: VerifiedCaller,
) {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe relational schema",
      description:
        "Inspect Stockroom's production PostgreSQL tables, columns, primary keys, foreign key targets, UNIQUE constraints, and CHECK constraints in `public`.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orgId: z.string(),
        schemas: z.array(z.string()),
        tableCount: z.number(),
        tables: z.array(
          z.object({
            schemaName: z.string(),
            tableName: z.string(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                nullable: z.boolean(),
                defaultValue: z.string().nullable(),
              }),
            ),
            constraints: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                definition: z.string(),
              }),
            ),
          }),
        ),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const { result } = await runForTenant((db) => describeSchema(db));

        const summaryLines = result.tables.map((t) => {
          const pk = t.constraints.find((c) => c.type === "PRIMARY KEY");
          const fks = t.constraints
            .filter((c) => c.type === "FOREIGN KEY")
            .map((c) => c.definition);
          return `- ${t.schemaName}.${t.tableName} (${t.columns.length} cols${pk ? `, PK: ${pk.definition}` : ""}${fks.length > 0 ? `, FKs: ${fks.join("; ")}` : ""})`;
        });

        return {
          structuredContent: {
            orgId: caller.orgId,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text:
                result.tableCount === 0
                  ? "No tables found in `public`. Run `npm run db:migrate` first."
                  : `Production schema for ${caller.orgName} (${caller.orgId}):\n${summaryLines.join("\n")}`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
