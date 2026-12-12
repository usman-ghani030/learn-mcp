-- Migration 001: Load the raw flat sales spreadsheet into `staging.flat_sales`.
-- Deliberate anomalies included for Step 05 comparison:
--   1. 1NF violation: `products_raw` holds multiple products in one cell on several rows.
--   2. Update anomaly: Karachi Foods (`cust_01`) changed city from 'Karachi' to 'Lahore',
--      leaving older rows with 'Karachi' and newer rows with 'Lahore'.
--   3. Insert anomaly: Cannot add a customer or product without fabricating an order row.
--   4. Delete anomaly: Deleting `ord_1010` removes the only record of customer `cust_06`
--      (Multan Cash & Carry) and product `prod_06` (Green Tea 500g).

CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE IF NOT EXISTS staging.flat_sales (
  row_id SERIAL PRIMARY KEY,
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  status TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_id TEXT,
  product_name TEXT,
  category_name TEXT,
  catalog_price_cents INTEGER,
  unit_price_cents INTEGER,
  quantity INTEGER,
  products_raw TEXT
);

INSERT INTO staging.flat_sales (
  org_id, order_id, order_date, status,
  customer_id, customer_name, customer_email, customer_city,
  product_id, product_name, category_name,
  catalog_price_cents, unit_price_cents, quantity, products_raw
) VALUES
  ('org_demo', 'ord_1001', '2026-01-12', 'delivered', 'cust_01', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'prod_01', 'Basmati Rice 25kg', 'Grains', 4800, 4500, 10, NULL),
  ('org_demo', 'ord_1001', '2026-01-12', 'delivered', 'cust_01', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'prod_02', 'Cooking Oil 5L', 'Oils', 2200, 2100, 15, NULL),
  ('org_demo', 'ord_1002', '2026-02-04', 'delivered', 'cust_02', 'Lahore Traders', 'buying@lahoretraders.pk', 'Lahore', 'prod_03', 'White Sugar 50kg', 'Pantry', 6500, 6500, 8, NULL),
  ('org_demo', 'ord_1003', '2026-03-19', 'delivered', 'cust_03', 'Islamabad Mart', 'supply@isbmart.pk', 'Islamabad', 'prod_01', 'Basmati Rice 25kg', 'Grains', 4800, 4600, 12, NULL),
  -- 1NF violation: repeating group of products packed into one text cell
  ('org_demo', 'ord_1004', '2026-04-08', 'delivered', 'cust_04', 'Faisalabad Wholesale', 'stock@faisalabadws.pk', 'Faisalabad', NULL, NULL, NULL, NULL, NULL, NULL, 'prod_02:Cooking Oil 5L:Oils:2200:2200:10;prod_04:Red Lentils 10kg:Grains:1900:1900:6'),
  ('org_demo', 'ord_1005', '2026-05-15', 'delivered', 'cust_01', 'Karachi Foods', 'orders@karachifoods.pk', 'Karachi', 'prod_05', 'Black Tea 1kg', 'Beverages', 1400, 1350, 20, NULL),
  ('org_demo', 'ord_1006', '2026-06-21', 'delivered', 'cust_02', 'Lahore Traders', 'buying@lahoretraders.pk', 'Lahore', 'prod_02', 'Cooking Oil 5L', 'Oils', 2200, 2200, 25, NULL),
  -- Update anomaly: Karachi Foods opened its main hub in Lahore; older rows still say Karachi
  ('org_demo', 'ord_1007', '2026-07-10', 'delivered', 'cust_01', 'Karachi Foods', 'orders@karachifoods.pk', 'Lahore', 'prod_01', 'Basmati Rice 25kg', 'Grains', 4800, 4800, 18, NULL),
  ('org_demo', 'ord_1007', '2026-07-10', 'delivered', 'cust_01', 'Karachi Foods', 'orders@karachifoods.pk', 'Lahore', 'prod_03', 'White Sugar 50kg', 'Pantry', 6500, 6500, 5, NULL),
  ('org_demo', 'ord_1008', '2026-08-14', 'delivered', 'cust_05', 'Peshawar Grocers', 'accounts@peshawargrocers.pk', 'Peshawar', 'prod_04', 'Red Lentils 10kg', 'Grains', 1900, 1900, 14, NULL),
  -- 1NF violation: repeating group in one cell
  ('org_demo', 'ord_1009', '2026-09-03', 'shipped', 'cust_03', 'Islamabad Mart', 'supply@isbmart.pk', 'Islamabad', NULL, NULL, NULL, NULL, NULL, NULL, 'prod_03:White Sugar 50kg:Pantry:6500:6500:4;prod_05:Black Tea 1kg:Beverages:1400:1400:12'),
  -- Delete anomaly: sole order referencing cust_06 (Multan Cash & Carry) and prod_06 (Green Tea 500g)
  ('org_demo', 'ord_1010', '2026-10-18', 'delivered', 'cust_06', 'Multan Cash & Carry', 'ops@multancash.pk', 'Multan', 'prod_06', 'Green Tea 500g', 'Beverages', 950, 950, 30, NULL),
  ('org_demo', 'ord_1011', '2026-11-09', 'confirmed', 'cust_01', 'Karachi Foods', 'orders@karachifoods.pk', 'Lahore', 'prod_02', 'Cooking Oil 5L', 'Oils', 2200, 2200, 20, NULL),
  ('org_demo', 'ord_1012', '2026-11-26', 'pending', 'cust_04', 'Faisalabad Wholesale', 'stock@faisalabadws.pk', 'Faisalabad', 'prod_01', 'Basmati Rice 25kg', 'Grains', 4800, 4800, 15, NULL);
