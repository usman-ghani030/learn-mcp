import path from "node:path";
import { Client } from "pg";
import { loadDatabaseUrl } from "./migrate.js";

function parseOrgIdArg(argv: string[]): string | undefined {
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--org-id" && argv[i + 1]) {
      return argv[i + 1];
    }
    if (argv[i].startsWith("--org-id=")) {
      return argv[i].slice("--org-id=".length);
    }
    if (!argv[i].startsWith("-")) {
      return argv[i];
    }
  }
  return undefined;
}

/**
 * Copies the sample `org_demo` sales dataset into a target `org_id` while
 * honoring `FORCE ROW LEVEL SECURITY`: reads source rows in an `org_demo`
 * transaction (`set_config`) and writes target rows in a `targetOrgId` transaction.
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
    // Transaction 1: read `org_demo` rows under forced RLS as `sourceOrgId`
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      sourceOrgId,
    ]);

    const categories = (
      await client.query<{ category_id: string; name: string }>(
        `SELECT category_id, name FROM public.categories WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const customers = (
      await client.query<{
        customer_id: string;
        name: string;
        email: string;
        city: string;
      }>(
        `SELECT customer_id, name, email, city FROM public.customers WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const products = (
      await client.query<{
        product_id: string;
        category_id: string;
        sku: string;
        name: string;
        catalog_price_cents: number;
        active: boolean;
      }>(
        `SELECT product_id, category_id, sku, name, catalog_price_cents, active
         FROM public.products WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const orders = (
      await client.query<{
        order_id: string;
        customer_id: string;
        order_date: string;
        status: string;
      }>(
        `SELECT order_id, customer_id, order_date::text AS order_date, status
         FROM public.orders WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const orderItems = (
      await client.query<{
        order_id: string;
        line_number: number;
        product_id: string;
        quantity: number;
        unit_price_cents: number;
      }>(
        `SELECT order_id, line_number, product_id, quantity, unit_price_cents
         FROM public.order_items WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    await client.query("COMMIT");

    // Transaction 2: write target rows under forced RLS as `targetOrgId`
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      targetOrgId,
    ]);

    for (const c of categories) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, c.category_id, c.name],
      );
    }

    for (const c of customers) {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, c.customer_id, c.name, c.email, c.city],
      );
    }

    for (const p of products) {
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price_cents, active)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [
          targetOrgId,
          p.product_id,
          p.category_id,
          p.sku,
          p.name,
          p.catalog_price_cents,
          p.active,
        ],
      );
    }

    for (const o of orders) {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4::date, $5)
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [targetOrgId, o.order_id, o.customer_id, o.order_date, o.status],
      );
    }

    for (const li of orderItems) {
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
        [
          targetOrgId,
          li.order_id,
          li.line_number,
          li.product_id,
          li.quantity,
          li.unit_price_cents,
        ],
      );
    }

    await client.query("COMMIT");
    console.log(
      `Seeded ${orders.length} order(s) for company '${targetOrgId}' from '${sourceOrgId}'.`,
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCliEntry) {
  const targetOrgArg = parseOrgIdArg(process.argv);
  if (!targetOrgArg) {
    console.error("Usage: npm run db:seed -- --org-id <ORG_ID>");
    process.exit(1);
  }
  const url = loadDatabaseUrl();
  seedCompanyFromDemo(url, targetOrgArg).catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
}
