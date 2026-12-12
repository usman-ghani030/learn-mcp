-- Migration 008: Enable pgvector extension, create tenant-scoped policy tables
-- (`policy_documents` and `policy_passages` with vector(1024)), add product semantic
-- descriptions + embeddings, and enforce forced RLS across all new tables.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS public.policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  source_name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

CREATE TABLE IF NOT EXISTS public.policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL CHECK (line >= 1),
  content TEXT NOT NULL CHECK (char_length(content) > 0),
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES public.policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

-- Add plain-sentence product descriptions, bge-m3 embedding column, and optional keyword tsvector
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE public.products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);
ALTER TABLE public.products
  ADD COLUMN IF NOT EXISTS search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector(
      'english',
      coalesce(sku, '') || ' ' || coalesce(name, '') || ' ' || coalesce(description, '')
    )
  ) STORED;

-- Seed sample product descriptions for `org_demo` inside an RLS-aware transaction setting.
DO $$
BEGIN
  PERFORM set_config('app.tenant_id', 'org_demo', true);

  IF EXISTS (SELECT 1 FROM public.categories WHERE org_id = 'org_demo' AND category_id = 'cat_grains') THEN
    UPDATE public.products SET description = 'Aged long-grain aromatic white basmati rice packed in moisture-resistant 25kg bulk sacks for wholesale grocers.'
      WHERE org_id = 'org_demo' AND product_id = 'prod_01';
    UPDATE public.products SET description = 'Refined double-filtered sunflower and canola cooking oil in 5L commercial jerrycans for restaurant and retail kitchens.'
      WHERE org_id = 'org_demo' AND product_id = 'prod_02';
    UPDATE public.products SET description = 'Fine refined cane white crystal sugar in heavy-duty 50kg distributor sacks for bakeries and pantry resellers.'
      WHERE org_id = 'org_demo' AND product_id = 'prod_03';
    UPDATE public.products SET description = 'Split red masoor lentils cleaned and graded in 10kg wholesale bags for everyday grocery replenishment.'
      WHERE org_id = 'org_demo' AND product_id = 'prod_04';
    UPDATE public.products SET description = 'Strong CTC loose-leaf black breakfast tea packed in 1kg aroma-sealed foil pouches for tea stalls and grocers.'
      WHERE org_id = 'org_demo' AND product_id = 'prod_05';
    UPDATE public.products SET description = 'Whole-leaf steamed green tea in 500g export cartons for hospitality and specialty beverage buyers.'
      WHERE org_id = 'org_demo' AND product_id = 'prod_06';

    INSERT INTO public.categories (org_id, category_id, name)
    VALUES ('org_demo', 'cat_coldchain', 'Cold Chain')
    ON CONFLICT (org_id, category_id) DO NOTHING;

    INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price_cents, active, description)
    VALUES
      ('org_demo', 'prod_07', 'cat_coldchain', 'COLD-24L', 'Cold-Chain Insulated Transport Cooler 24L', 18500, true, 'Medical-grade insulated transport cooler box designed for keeping vaccines, insulin, and perishable biological shipments cold between 2C and 8C during transit.'),
      ('org_demo', 'prod_08', 'cat_coldchain', 'ICE-PACK-20', 'Phase-Change Thermal Gel Freeze Pack -20C', 3200, true, 'Reusable phase-change freezer brick engineered to maintain deep sub-zero cold storage temperatures for frozen foods and temperature-sensitive clinic deliveries.')
    ON CONFLICT (org_id, product_id) DO NOTHING;
  END IF;
END
$$;

-- Least-privilege permissions for mcp_connector and TRUNCATE lock-down
GRANT SELECT, INSERT, UPDATE, DELETE ON public.policy_documents, public.policy_passages TO mcp_connector;
REVOKE TRUNCATE ON public.policy_documents, public.policy_passages FROM PUBLIC, mcp_connector, CURRENT_USER;

ALTER TABLE public.policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_documents;
CREATE POLICY tenant_isolation ON public.policy_documents
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));

ALTER TABLE public.policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON public.policy_passages;
CREATE POLICY tenant_isolation ON public.policy_passages
  USING (org_id = NULLIF(current_setting('app.tenant_id', true), ''))
  WITH CHECK (org_id = NULLIF(current_setting('app.tenant_id', true), ''));
