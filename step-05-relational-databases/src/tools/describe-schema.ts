import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { VerifiedCaller } from "../auth/better-auth.js";
import { DatabaseConfigurationError, type QueryExecutor } from "../db/client.js";
import { describeSchema } from "../db/queries.js";

export type RunDbFn = <T>(fn: (db: QueryExecutor) => Promise<T>) => Promise<T>;

/**
 * Formats a concise human- and model-readable error response for read-only DB tools.
 */
export function formatToolError(err: unknown) {
  const message =
    err instanceof DatabaseConfigurationError
      ? err.message
      : err instanceof Error
        ? `Database query failed: ${err.message}`
        : "Database query failed due to an unknown error.";
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Registers the `describe_schema` read-only tool against the caller's Postgres database.
 */
export function registerDescribeSchemaTool(
  server: McpServer,
  runDb: RunDbFn,
  caller: VerifiedCaller,
) {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe relational schema",
      description:
        "Inspect the live PostgreSQL tables, columns, nullability, primary keys, foreign keys, UNIQUE constraints, and CHECK constraints in Stockroom's relational sales database. Use this first when asked to explain the data model, keys, constraints, or multi-tenant org_id structure. Set includeStaging=true to also inspect staging.flat_sales and the 1NF/2NF teaching tables.",
      inputSchema: z.object({
        includeStaging: z
          .boolean()
          .optional()
          .describe(
            "When true, includes the unnormalized `staging` teaching tables (`flat_sales`, `sales_1nf`, `orders_2nf`, `order_lines_2nf`) alongside `public`.",
          ),
      }),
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
    async ({ includeStaging }) => {
      try {
        const result = await runDb((db) =>
          describeSchema(db, includeStaging ?? false),
        );

        const summaryLines = result.tables.map((t) => {
          const pk = t.constraints.find((c) => c.type === "PRIMARY KEY");
          const fkCount = t.constraints.filter((c) => c.type === "FOREIGN KEY").length;
          return `- ${t.schemaName}.${t.tableName} (${t.columns.length} columns${pk ? `, PK: ${pk.definition}` : ""}, FKs: ${fkCount})`;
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
                  ? "No tables found in the requested schemas. Run `npm run db:migrate` first."
                  : `Found ${result.tableCount} tables across [${result.schemas.join(", ")}] for company ${caller.orgName} (${caller.orgId}):\n${summaryLines.join("\n")}`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
