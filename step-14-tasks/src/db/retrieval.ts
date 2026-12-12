import type { QueryExecutor } from "./client.js";
import {
  DEFAULT_SIMILARITY_THRESHOLD,
  splitPolicyIntoRules,
  toPgVectorLiteral,
  type Embedder,
} from "../embeddings/embedder.js";

export const SEARCH_SALES_POLICY_SQL = `
  SELECT
    p.document_id AS "documentId",
    d.title AS title,
    d.source_name AS "sourceName",
    p.line AS line,
    p.content AS content,
    (1 - (p.embedding <=> $2::vector(1024)))::double precision AS similarity
  FROM public.policy_passages p
  JOIN public.policy_documents d
    ON d.org_id = p.org_id AND d.document_id = p.document_id
  WHERE p.org_id = $1
    AND d.org_id = $1
  ORDER BY p.embedding <=> $2::vector(1024) ASC
  LIMIT 3
`;

export const FIND_PRODUCTS_HYBRID_SQL = `
  SELECT
    p.product_id AS "productId",
    p.sku AS sku,
    p.name AS name,
    p.description AS description,
    p.catalog_price_cents::bigint AS "catalogPriceCents",
    (
      CASE
        WHEN p.description_embedding IS NOT NULL
        THEN (1 - (p.description_embedding <=> $2::vector(1024)))::double precision
        ELSE 0::double precision
      END
    ) AS similarity,
    (
      lower(p.sku) = lower($3)
      OR p.sku ILIKE $4
      OR ($5 <> '' AND p.search_tsv @@ websearch_to_tsquery('english', $5))
    ) AS "keywordMatch"
  FROM public.products p
  WHERE p.org_id = $1
    AND p.active = true
  ORDER BY
    (CASE WHEN lower(p.sku) = lower($3) THEN 1 ELSE 0 END) DESC,
    (CASE WHEN p.sku ILIKE $4 THEN 1 ELSE 0 END) DESC,
    (
      CASE
        WHEN p.description_embedding IS NOT NULL
        THEN (1 - (p.description_embedding <=> $2::vector(1024)))::double precision
        ELSE 0::double precision
      END
    ) DESC,
    p.product_id ASC
  LIMIT $6
`;

export const UPSERT_POLICY_DOCUMENT_SQL = `
  INSERT INTO public.policy_documents (org_id, document_id, title, source_name, version, updated_at)
  VALUES ($1, $2, $3, $4, 1, now())
  ON CONFLICT (org_id, document_id) DO UPDATE SET
    title = EXCLUDED.title,
    source_name = EXCLUDED.source_name,
    version = public.policy_documents.version + 1,
    updated_at = now()
  RETURNING version
`;

export const DELETE_POLICY_PASSAGES_SQL = `
  DELETE FROM public.policy_passages
  WHERE org_id = $1 AND document_id = $2
`;

export const INSERT_POLICY_PASSAGE_SQL = `
  INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
  VALUES ($1, $2, $3, $4, $5::vector(1024))
`;

export const AUDITABLE_RETRIEVAL_QUERIES: ReadonlyArray<{
  name: string;
  sql: string;
}> = [
  { name: "search_sales_policy", sql: SEARCH_SALES_POLICY_SQL },
  { name: "find_products", sql: FIND_PRODUCTS_HYBRID_SQL },
  { name: "add_policy_document:upsert_doc", sql: UPSERT_POLICY_DOCUMENT_SQL },
  { name: "add_policy_document:delete_passages", sql: DELETE_POLICY_PASSAGES_SQL },
  { name: "add_policy_document:insert_passage", sql: INSERT_POLICY_PASSAGE_SQL },
];

export interface PolicyPassageHit {
  documentId: string;
  title: string;
  sourceName: string;
  line: number;
  content: string;
  similarity: number;
}

export interface SearchSalesPolicyResult {
  query: string;
  threshold: number;
  topSimilarity: number;
  abstained: boolean;
  message: string;
  passages: PolicyPassageHit[];
}

export interface ProductSearchHit {
  productId: string;
  sku: string;
  name: string;
  description: string | null;
  catalogPriceCents: number;
  similarity: number;
  keywordMatch: boolean;
}

export interface FindProductsResult {
  query: string;
  threshold: number;
  abstained: boolean;
  products: ProductSearchHit[];
}

/**
 * Searches company policy passages by cosine meaning (`pgvector`), returning up to
 * three cited hits or abstaining cleanly when below `threshold`.
 */
export async function searchSalesPolicy(
  db: QueryExecutor,
  orgId: string,
  embedder: Embedder,
  query: string,
  threshold: number = DEFAULT_SIMILARITY_THRESHOLD,
): Promise<SearchSalesPolicyResult> {
  const [queryVec] = await embedder.embed([query]);
  const rows = await db.query<PolicyPassageHit>(SEARCH_SALES_POLICY_SQL, [
    orgId,
    toPgVectorLiteral(queryVec),
  ]);

  const topSimilarity = rows[0] ? Number(rows[0].similarity) : 0;
  const passing = rows
    .filter((row) => Number(row.similarity) >= threshold)
    .map((row) => ({
      ...row,
      line: Number(row.line),
      similarity: Number(Number(row.similarity).toFixed(4)),
    }));

  if (passing.length === 0) {
    return {
      query,
      threshold,
      topSimilarity: Number(topSimilarity.toFixed(4)),
      abstained: true,
      message:
        "No company policy passage cleared the confidence threshold. Tell the user plainly that the company's policies do not cover this question.",
      passages: [],
    };
  }

  return {
    query,
    threshold,
    topSimilarity: Number(topSimilarity.toFixed(4)),
    abstained: false,
    message: `Found ${passing.length} matching policy passage(s). Cite each documentId and line number in your answer.`,
    passages: passing,
  };
}

/**
 * Searches active company products by description meaning + optional SKU/keyword boost.
 */
export async function findProductsByMeaning(
  db: QueryExecutor,
  orgId: string,
  embedder: Embedder,
  query: string,
  limit: number = 5,
  threshold: number = 0.42,
): Promise<FindProductsResult> {
  const [queryVec] = await embedder.embed([query]);
  const skuGuess = query.trim();
  const rows = await db.query<ProductSearchHit>(FIND_PRODUCTS_HYBRID_SQL, [
    orgId,
    toPgVectorLiteral(queryVec),
    skuGuess,
    `%${skuGuess}%`,
    skuGuess,
    limit,
  ]);

  const passing = rows
    .filter((row) => row.keywordMatch || Number(row.similarity) >= threshold)
    .map((row) => ({
      ...row,
      catalogPriceCents: Number(row.catalogPriceCents),
      similarity: Number(Number(row.similarity).toFixed(4)),
    }));

  return {
    query,
    threshold,
    abstained: passing.length === 0,
    products: passing,
  };
}

/**
 * Splits `markdown` into rule passages, embeds them, and replaces the previous
 * version of `documentId` for `orgId` atomically inside one tenant transaction.
 */
export async function upsertPolicyDocument(
  db: QueryExecutor,
  orgId: string,
  embedder: Embedder,
  input: {
    documentId: string;
    title: string;
    markdown: string;
  },
) {
  const rules = splitPolicyIntoRules(input.markdown);
  const vectors = await embedder.embed(rules.map((r) => r.content));

  const versionRows = await db.query<{ version: number }>(
    UPSERT_POLICY_DOCUMENT_SQL,
    [orgId, input.documentId, input.title, `uploaded/${input.documentId}`],
  );
  const version = Number(versionRows[0]?.version ?? 1);

  await db.query(DELETE_POLICY_PASSAGES_SQL, [orgId, input.documentId]);

  for (let i = 0; i < rules.length; i++) {
    await db.query(INSERT_POLICY_PASSAGE_SQL, [
      orgId,
      input.documentId,
      rules[i].line,
      rules[i].content,
      toPgVectorLiteral(vectors[i]),
    ]);
  }

  return {
    documentId: input.documentId,
    title: input.title,
    version,
    passageCount: rules.length,
  };
}
