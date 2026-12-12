-- Migration 003: Second Normal Form (2NF).
-- Rule: Every non-key column must depend on the *whole* composite key `(org_id, order_id, line_number)`.
-- Columns broken out:
--   - `order_date`, `status`, `customer_*` depend only on `(org_id, order_id)` -> `staging.orders_2nf`
--   - `product_name`, `category_name`, `catalog_price_cents` depend on `(org_id, product_id)` (resolved in 3NF)
--   - `quantity`, `unit_price_cents` depend on the full line key -> `staging.order_lines_2nf`

CREATE TABLE IF NOT EXISTS staging.orders_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  PRIMARY KEY (org_id, order_id)
);

CREATE TABLE IF NOT EXISTS staging.order_lines_2nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  line_number INTEGER NOT NULL CHECK (line_number > 0),
  product_id TEXT NOT NULL,
  product_name TEXT NOT NULL,
  category_name TEXT NOT NULL,
  catalog_price_cents INTEGER NOT NULL CHECK (catalog_price_cents >= 0),
  unit_price_cents INTEGER NOT NULL CHECK (unit_price_cents >= 0),
  quantity INTEGER NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, line_number),
  FOREIGN KEY (org_id, order_id) REFERENCES staging.orders_2nf (org_id, order_id) ON DELETE CASCADE
);

INSERT INTO staging.orders_2nf (
  org_id, order_id, order_date, status,
  customer_id, customer_name, customer_email, customer_city
)
SELECT DISTINCT ON (org_id, order_id)
  org_id, order_id, order_date, status,
  customer_id, customer_name, customer_email, customer_city
FROM staging.sales_1nf
ORDER BY org_id, order_id, line_number
ON CONFLICT (org_id, order_id) DO NOTHING;

INSERT INTO staging.order_lines_2nf (
  org_id, order_id, line_number,
  product_id, product_name, category_name,
  catalog_price_cents, unit_price_cents, quantity
)
SELECT
  org_id, order_id, line_number,
  product_id, product_name, category_name,
  catalog_price_cents, unit_price_cents, quantity
FROM staging.sales_1nf
ON CONFLICT (org_id, order_id, line_number) DO NOTHING;
