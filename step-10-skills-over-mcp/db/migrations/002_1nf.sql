-- Migration 002: First Normal Form (1NF).
-- Rule: Every cell holds one atomic value; no repeating groups (`products_raw`).
-- Composite primary key `(org_id, order_id, line_number)` identifies every atomic order line.

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  order_date DATE NOT NULL,
  status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  catalog_price_cents INTEGER NOT NULL CHECK (catalog_price_cents >= 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, line_number)
);

WITH expanded AS (
  SELECT
    org_id,
    order_id,
    order_date,
    status,
    customer_id,
    customer_name,
    customer_email,
    customer_city,
    product_id,
    product_name,
    category_name,
    catalog_price_cents,
    unit_price_cents,
    quantity
  FROM staging.flat_sales
  WHERE products_raw IS NULL

  UNION ALL

  SELECT
    f.org_id,
    f.order_id,
    f.order_date,
    f.status,
    f.customer_id,
    f.customer_name,
    f.customer_email,
    f.customer_city,
    split_part(item, ':', 1) AS product_id,
    split_part(item, ':', 2) AS product_name,
    split_part(item, ':', 3) AS category_name,
    split_part(item, ':', 4)::INTEGER AS catalog_price_cents,
    split_part(item, ':', 5)::INTEGER AS unit_price_cents,
    split_part(item, ':', 6)::INTEGER AS quantity
  FROM staging.flat_sales f,
       LATERAL regexp_split_to_table(f.products_raw, ';') AS item
  WHERE f.products_raw IS NOT NULL
),
numbered AS (
  SELECT
    *,
    ROW_NUMBER() OVER (PARTITION BY org_id, order_id ORDER BY product_id) AS line_number
  FROM expanded
)
INSERT INTO staging.sales_1nf (
  org_id, order_id, line_number, order_date, status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name,
  catalog_price_cents, unit_price_cents, quantity
)
SELECT
  org_id, order_id, line_number, order_date, status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name,
  catalog_price_cents, unit_price_cents, quantity
FROM numbered
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
