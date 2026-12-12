import { Client } from "pg";
import { loadDatabaseUrl } from "./migrate.js";

/**
 * Copies the sample `org_demo` sales dataset (both `staging.flat_sales` and the
 * normalized 3NF tables) into a target `org_id` so a signed-in user sees realistic
 * Stockroom sales history in their own company.
 */
export async function seedCompanyFromDemo(
  connectionString: string,
  targetOrgId: string,
  sourceOrgId: string = "org_demo",
): Promise<void> {
  if (!targetOrgId.trim()) {
    throw new Error("Target org_id is required.");
  }

  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres seed client error:", err);
  });

  await client.connect();
  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO staging.flat_sales (
         org_id, order_id, order_date, status,
         customer_id, customer_name, customer_email, customer_city,
         product_id, product_name, category_name,
         catalog_price_cents, unit_price_cents, quantity, products_raw
       )
       SELECT
         $1, order_id, order_date, status,
         customer_id, customer_name, customer_email, customer_city,
         product_id, product_name, category_name,
         catalog_price_cents, unit_price_cents, quantity, products_raw
       FROM staging.flat_sales s
       WHERE s.org_id = $2
         AND NOT EXISTS (
           SELECT 1 FROM staging.flat_sales t
           WHERE t.org_id = $1 AND t.order_id = s.order_id
         )`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO public.categories (org_id, category_id, name)
       SELECT $1, category_id, name
       FROM public.categories
       WHERE org_id = $2
       ON CONFLICT (org_id, category_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO public.customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city
       FROM public.customers
       WHERE org_id = $2
       ON CONFLICT (org_id, customer_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price_cents, active)
       SELECT $1, product_id, category_id, sku, name, catalog_price_cents, active
       FROM public.products
       WHERE org_id = $2
       ON CONFLICT (org_id, product_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
       SELECT $1, order_id, customer_id, order_date, status
       FROM public.orders
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query(
      `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
       SELECT $1, order_id, line_number, product_id, quantity, unit_price_cents
       FROM public.order_items
       WHERE org_id = $2
       ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
      [targetOrgId, sourceOrgId],
    );

    await client.query("COMMIT");
    console.log(`Seeded sales data for company '${targetOrgId}' from '${sourceOrgId}'.`);
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

const targetOrgArg = process.argv[2];
if (targetOrgArg) {
  const url = loadDatabaseUrl();
  seedCompanyFromDemo(url, targetOrgArg).catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
}
