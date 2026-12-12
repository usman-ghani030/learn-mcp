-- Migration 004: Third Normal Form (3NF) in `public`.
-- Rule: No non-key column depends on another non-key column (remove transitive dependencies).
--   - `customer_name`, `customer_email`, `customer_city` depend on `customer_id` -> `public.customers`
--   - `category_name` becomes its own lookup table `public.categories`
--   - `product_name`, `category_id`, `catalog_price_cents` depend on `product_id` -> `public.products`
--   - `unit_price_cents` is kept on `public.order_items` *on purpose* as a historical copy
--     so changing catalog prices never alters past order totals.
-- Tenant safety: Every table carries `org_id` in its primary key and every foreign key
-- includes `org_id`, preventing cross-tenant references at the database layer.

CREATE TABLE IF NOT EXISTS public.categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE IF NOT EXISTS public.customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  email TEXT NOT NULL CHECK (position('@' IN email) > 1),
  city TEXT NOT NULL CHECK (length(trim(city)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE IF NOT EXISTS public.products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  sku TEXT NOT NULL CHECK (length(trim(sku)) > 0),
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  catalog_price_cents INTEGER NOT NULL CHECK (catalog_price_cents >= 0),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku),
  FOREIGN KEY (org_id, category_id) REFERENCES public.categories (org_id, category_id)
);

CREATE TABLE IF NOT EXISTS public.orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'shipped', 'delivered', 'cancelled')),
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES public.customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS public.order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id) REFERENCES public.orders (org_id, order_id) ON DELETE CASCADE,
  FOREIGN KEY (org_id, product_id) REFERENCES public.products (org_id, product_id)
);

-- Populate categories
INSERT INTO public.categories (org_id, category_id, name)
SELECT DISTINCT
  org_id,
  'cat_' || lower(regexp_replace(category_name, '[^a-zA-Z0-9]+', '_', 'g')) AS category_id,
  category_name
FROM staging.order_lines_2nf
ON CONFLICT (org_id, category_id) DO NOTHING;

-- Populate customers using each customer's latest recorded city (resolving Karachi -> Lahore)
INSERT INTO public.customers (org_id, customer_id, name, email, city)
SELECT DISTINCT ON (org_id, customer_id)
  org_id,
  customer_id,
  customer_name,
  customer_email,
  customer_city
FROM staging.orders_2nf
ORDER BY org_id, customer_id, order_date DESC, order_id DESC
ON CONFLICT (org_id, customer_id) DO NOTHING;

-- Populate products
INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price_cents)
SELECT DISTINCT ON (org_id, product_id)
  org_id,
  product_id,
  'cat_' || lower(regexp_replace(category_name, '[^a-zA-Z0-9]+', '_', 'g')) AS category_id,
  'SKU-' || upper(product_id),
  product_name,
  catalog_price_cents
FROM staging.order_lines_2nf
ORDER BY org_id, product_id
ON CONFLICT (org_id, product_id) DO NOTHING;

-- Populate orders
INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
SELECT
  org_id,
  order_id,
  customer_id,
  order_date,
  status
FROM staging.orders_2nf
ON CONFLICT (org_id, order_id) DO NOTHING;

-- Populate order_items (preserving historical unit_price_cents)
INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
SELECT
  org_id,
  order_id,
  line_number,
  product_id,
  quantity,
  unit_price_cents
FROM staging.order_lines_2nf
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
