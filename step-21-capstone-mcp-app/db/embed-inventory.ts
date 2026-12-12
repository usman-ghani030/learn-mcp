import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import {
  createEmbedder,
  splitPolicyIntoRules,
  toPgVectorLiteral,
} from "../src/embeddings/embedder.js";
import { loadDatabaseUrl, loadVar } from "./migrate.js";

export async function embedInventoryOrg(connectionString: string, orgId: string) {
  const embedder = createEmbedder({
    mode: loadVar("EMBEDDING_MODE"),
    accountId: loadVar("CLOUDFLARE_ACCOUNT_ID"),
    workersAiToken: loadVar("WORKERS_AI_API_TOKEN"),
  });

  const dir = path.resolve(import.meta.dirname, "..", "policies", "inventory");
  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
  const client = new Client({ connectionString });
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

    for (const file of files) {
      const md = fs.readFileSync(path.join(dir, file), "utf8");
      const title =
        md.split(/\r?\n/).find((l) => l.trim().startsWith("#"))?.replace(/^#+\s*/, "").trim() ||
        file;
      const rules = splitPolicyIntoRules(md);
      const vecs = await embedder.embed(rules.map((r) => r.content));

      await client.query(
        `INSERT INTO public.supplier_policy_docs (org_id, document_id, title, source_name)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, document_id) DO UPDATE SET title = EXCLUDED.title, updated_at = now()`,
        [orgId, file, title, `policies/inventory/${file}`],
      );
      await client.query(
        `DELETE FROM public.supplier_policy_passages WHERE org_id = $1 AND document_id = $2`,
        [orgId, file],
      );
      for (let i = 0; i < rules.length; i++) {
        await client.query(
          `INSERT INTO public.supplier_policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector(1024))`,
          [orgId, file, rules[i].line, rules[i].content, toPgVectorLiteral(vecs[i])],
        );
      }
      console.log(`Stored ${rules.length} passages for ${file} (${orgId}).`);
    }

    const { rows: items } = await client.query<{ sku: string; name: string; description: string }>(
      `SELECT sku, name, description FROM public.inventory_items WHERE org_id = $1 ORDER BY sku ASC`,
      [orgId],
    );
    if (items.length > 0) {
      const vecs = await embedder.embed(items.map((it) => `${it.name}: ${it.description}`));
      for (let i = 0; i < items.length; i++) {
        await client.query(
          `UPDATE public.inventory_items SET description_embedding = $1::vector(1024) WHERE org_id = $2 AND sku = $3`,
          [toPgVectorLiteral(vecs[i]), orgId, items[i].sku],
        );
      }
      console.log(`Embedded ${items.length} inventory SKUs for ${orgId}.`);
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCli) {
  const orgId = process.argv[2]?.trim() || "org_inv_alpha";
  embedInventoryOrg(loadDatabaseUrl(), orgId).catch((err) => {
    console.error("Inventory embed failed:", err);
    process.exit(1);
  });
}
