-- Migration 009: Add HNSW cosine indexes for pgvector nearest-neighbour search
-- and GIN index for keyword / SKU lookup alongside semantic search.

CREATE INDEX IF NOT EXISTS idx_policy_passages_embedding_hnsw
  ON public.policy_passages
  USING hnsw (embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_description_embedding_hnsw
  ON public.products
  USING hnsw (description_embedding vector_cosine_ops);

CREATE INDEX IF NOT EXISTS idx_products_search_tsv
  ON public.products
  USING gin (search_tsv);
