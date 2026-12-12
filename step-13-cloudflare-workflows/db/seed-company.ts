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
 * Copies the sample `org_demo` dataset (catalog, customers, orders, order_items,
 * plus product descriptions/embeddings and policy passages) into `targetOrgId`
 * inside `FORCE ROW LEVEL SECURITY` tenant transactions.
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
        description: string | null;
        embedding_text: string | null;
      }>(
        `SELECT product_id, category_id, sku, name, catalog_price_cents, active,
                description, description_embedding::text AS embedding_text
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

    const policyDocs = (
      await client.query<{
        document_id: string;
        title: string;
        source_name: string;
        version: number;
      }>(
        `SELECT document_id, title, source_name, version
         FROM public.policy_documents WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    const policyPassages = (
      await client.query<{
        document_id: string;
        line: number;
        content: string;
        embedding_text: string;
      }>(
        `SELECT document_id, line, content, embedding::text AS embedding_text
         FROM public.policy_passages WHERE org_id = $1`,
        [sourceOrgId],
      )
    ).rows;

    await client.query("COMMIT");

    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [
      targetOrgId,
    ]);

    for (const c of categories) {
      await client.query(
        `INSERT INTO public.categories (org_id, category_id, name)
         VALUES ($1, $2, $3) ON CONFLICT (org_id, category_id) DO NOTHING`,
        [targetOrgId, c.category_id, c.name],
      );
    }

    for (const c of customers) {
      await client.query(
        `INSERT INTO public.customers (org_id, customer_id, name, email, city)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [targetOrgId, c.customer_id, c.name, c.email, c.city],
      );
    }

    for (const p of products) {
      await client.query(
        `INSERT INTO public.products (org_id, product_id, category_id, sku, name, catalog_price_cents, active, description, description_embedding)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::vector(1024))
         ON CONFLICT (org_id, product_id) DO UPDATE SET
           description = COALESCE(EXCLUDED.description, public.products.description),
           description_embedding = COALESCE(EXCLUDED.description_embedding, public.products.description_embedding)`,
        [
          targetOrgId,
          p.product_id,
          p.category_id,
          p.sku,
          p.name,
          p.catalog_price_cents,
          p.active,
          p.description,
          p.embedding_text,
        ],
      );
    }

    for (const o of orders) {
      await client.query(
        `INSERT INTO public.orders (org_id, order_id, customer_id, order_date, status)
         VALUES ($1, $2, $3, $4::date, $5) ON CONFLICT (org_id, order_id) DO NOTHING`,
        [targetOrgId, o.order_id, o.customer_id, o.order_date, o.status],
      );
    }

    for (const li of orderItems) {
      await client.query(
        `INSERT INTO public.order_items (org_id, order_id, line_number, product_id, quantity, unit_price_cents)
         VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (org_id, order_id, line_number) DO NOTHING`,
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

    for (const d of policyDocs) {
      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, source_name, version)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, document_id) DO NOTHING`,
        [targetOrgId, d.document_id, d.title, d.source_name, d.version],
      );
    }

    for (const p of policyPassages) {
      await client.query(
        `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
         VALUES ($1, $2, $3, $4, $5::vector(1024)) ON CONFLICT (org_id, document_id, line) DO NOTHING`,
        [targetOrgId, p.document_id, p.line, p.content, p.embedding_text],
      );
    }

    await client.query("COMMIT");
    console.log(
      `Seeded ${orders.length} order(s), ${products.length} product(s), and ${policyPassages.length} policy passage(s) for '${targetOrgId}'.`,
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end().catch(() => undefined);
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
