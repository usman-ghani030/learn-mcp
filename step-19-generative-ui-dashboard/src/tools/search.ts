import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  findProductsByMeaning,
  searchSalesPolicy,
  upsertPolicyDocument,
} from "../db/retrieval.js";
import {
  createEmbedder,
  DEFAULT_SIMILARITY_THRESHOLD,
} from "../embeddings/embedder.js";
import { requireAdminRole, type TenantContext } from "../tenant/context.js";
import {
  enforceWriteRateLimit,
  formatToolError,
  type RunTenantDbFn,
} from "./shared.js";

function getThreshold(env: Env): number {
  const raw = (env as unknown as { POLICY_SIMILARITY_THRESHOLD?: string })
    .POLICY_SIMILARITY_THRESHOLD;
  const parsed = raw ? Number(raw) : DEFAULT_SIMILARITY_THRESHOLD;
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1
    ? parsed
    : DEFAULT_SIMILARITY_THRESHOLD;
}

function resolveWorkerEmbedder(env: Env) {
  const raw = env as unknown as {
    AI?: unknown;
    EMBEDDING_MODE?: string;
  };
  return createEmbedder({
    ai: raw.AI,
    mode: raw.EMBEDDING_MODE,
  });
}

/**
 * Registers the three Step 08 semantic search & document ingestion tools:
 * - `search_sales_policy` (read-only, cites document+line or abstains)
 * - `find_products` (read-only, hybrid meaning + SKU/FTS lookup)
 * - `add_policy_document` (admin-only, embeds via Workers AI & replaces atomically)
 */
export function registerSearchTools(
  server: McpServer,
  env: Env,
  runForTenant: RunTenantDbFn,
  ctx: TenantContext,
) {
  const embedder = resolveWorkerEmbedder(env);
  const threshold = getThreshold(env);

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search company sales policies",
      description:
        "Search the signed-in company's sales policies by meaning using pgvector cosine similarity (returns top matching lines or `abstained: true`). Cite returned `documentId` and `line` numbers; if `abstained` is true, state that the policies do not cover the question.",
      inputSchema: z.object({
        query: z
          .string()
          .min(2, "Provide a policy question to search.")
          .max(500)
          .describe(
            "Natural-language question about discounts, returns, credit limits, or company rules.",
          ),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        orgName: z.string(),
        query: z.string(),
        threshold: z.number(),
        topSimilarity: z.number(),
        abstained: z.boolean(),
        message: z.string(),
        passages: z.array(
          z.object({
            documentId: z.string(),
            title: z.string(),
            sourceName: z.string(),
            line: z.number(),
            content: z.string(),
            similarity: z.number(),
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
    async ({ query }) => {
      try {
        const { result } = await runForTenant((db) =>
          searchSalesPolicy(db, ctx.orgId, embedder, query, threshold),
        );

        const text = result.abstained
          ? `[ABSTAINED | top similarity ${result.topSimilarity} < ${result.threshold}] The policies for ${ctx.orgName} do not cover this question. Tell the user plainly that it is not covered.`
          : [
              `Matched ${result.passages.length} policy passage(s) for ${ctx.orgName} (cite source document & line):`,
              ...result.passages.map(
                (p) =>
                  `- [${p.documentId} line ${p.line}] (similarity ${p.similarity}): ${p.content}`,
              ),
            ].join("\n");

        return {
          structuredContent: {
            orgId: ctx.orgId,
            orgName: ctx.orgName,
            ...result,
          },
          content: [{ type: "text" as const, text }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning or SKU",
      description:
        "Find active products in your company's catalog by natural-language description ('something for keeping vaccines cold') or exact SKU/keyword using pgvector semantic similarity plus full-text/SKU match. Cite returned SKUs and descriptions when answering.",
      inputSchema: z.object({
        query: z
          .string()
          .min(2, "Provide a product description or SKU to search.")
          .max(300)
          .describe("Description, use case, or SKU code to look up."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(20)
          .optional()
          .describe("Maximum products to return (1-20, default 5)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        query: z.string(),
        threshold: z.number(),
        abstained: z.boolean(),
        products: z.array(
          z.object({
            productId: z.string(),
            sku: z.string(),
            name: z.string(),
            description: z.string().nullable(),
            catalogPriceCents: z.number(),
            similarity: z.number(),
            keywordMatch: z.boolean(),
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
    async ({ query, limit }) => {
      try {
        const { result } = await runForTenant((db) =>
          findProductsByMeaning(db, ctx.orgId, embedder, query, limit ?? 5),
        );

        const text = result.abstained
          ? `No active products matched "${query}" in ${ctx.orgName}.`
          : [
              `Found ${result.products.length} product(s) for ${ctx.orgName}:`,
              ...result.products.map(
                (p) =>
                  `- ${p.name} (ID: ${p.productId}, SKU: ${p.sku}, $${(p.catalogPriceCents / 100).toFixed(2)}, sim ${p.similarity}${p.keywordMatch ? ", exact/keyword match" : ""}): ${p.description ?? "No description."}`,
              ),
            ].join("\n");

        return {
          structuredContent: {
            orgId: ctx.orgId,
            ...result,
          },
          content: [{ type: "text" as const, text }],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add or update policy document (admin only)",
      description:
        "Admin-only tool that splits a Markdown sales policy into numbered rules, embeds every rule with `@cf/baai/bge-m3` (1,024 dimensions), and atomically replaces the previous version of that document for the signed-in company.",
      inputSchema: z.object({
        documentId: z
          .string()
          .regex(/^[a-z0-9][a-z0-9._-]{1,60}$/, "Use a lowercase filename like 'discounts.md'.")
          .describe("Document identifier within your company (e.g. 'cold-chain.md')."),
        title: z
          .string()
          .min(3)
          .max(120)
          .describe("Human-readable document title."),
        content: z
          .string()
          .min(10)
          .max(20_000)
          .describe("Markdown or numbered list of policy rules (max 20,000 chars, max 50 rules)."),
      }),
      outputSchema: z.object({
        orgId: z.string(),
        documentId: z.string(),
        title: z.string(),
        version: z.number(),
        passageCount: z.number(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ documentId, title, content }) => {
      try {
        await enforceWriteRateLimit(env, ctx, "add_policy_document");
        requireAdminRole(ctx);

        const { result } = await runForTenant((db) =>
          upsertPolicyDocument(db, ctx.orgId, embedder, {
            documentId,
            title,
            markdown: content,
          }),
        );

        return {
          structuredContent: {
            orgId: ctx.orgId,
            ...result,
          },
          content: [
            {
              type: "text" as const,
              text: `Stored policy "${result.documentId}" (v${result.version}) with ${result.passageCount} embedded rule passage(s) for ${ctx.orgName}.`,
            },
          ],
        };
      } catch (err) {
        return formatToolError(err);
      }
    },
  );
}
