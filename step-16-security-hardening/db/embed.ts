import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";
import {
  createEmbedder,
  splitPolicyIntoRules,
  toPgVectorLiteral,
} from "../src/embeddings/embedder.js";
import { loadDatabaseUrl, loadVar } from "./migrate.js";

function parseArgs(argv: string[]): {
  orgId: string;
  profile: "standard" | "enterprise";
} {
  let orgId = "org_demo";
  let profile: "standard" | "enterprise" = "standard";

  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "--org-id" && argv[i + 1]) {
      orgId = argv[i + 1];
      i++;
    } else if (argv[i].startsWith("--org-id=")) {
      orgId = argv[i].slice("--org-id=".length);
    } else if (argv[i] === "--profile" && argv[i + 1]) {
      profile = argv[i + 1] === "enterprise" ? "enterprise" : "standard";
      i++;
    } else if (argv[i].startsWith("--profile=")) {
      profile =
        argv[i].slice("--profile=".length) === "enterprise"
          ? "enterprise"
          : "standard";
    }
  }
  return { orgId, profile };
}

export function loadPolicyDocs(profile: "standard" | "enterprise"): Array<{
  documentId: string;
  title: string;
  sourceName: string;
  markdown: string;
}> {
  const dir = path.resolve(import.meta.dirname, "..", "policies", profile);
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort();

  return files.map((file) => {
    const markdown = fs.readFileSync(path.join(dir, file), "utf8");
    const heading =
      markdown
        .split(/\r?\n/)
        .find((l) => l.trim().startsWith("#"))
        ?.replace(/^#+\s*/, "")
        .trim() || file;
    return {
      documentId: file,
      title: heading,
      sourceName: `policies/${profile}/${file}`,
      markdown,
    };
  });
}

async function main() {
  const { orgId, profile } = parseArgs(process.argv);
  const connectionString = loadDatabaseUrl();

  const embedder = createEmbedder({
    mode: loadVar("EMBEDDING_MODE"),
    accountId: loadVar("CLOUDFLARE_ACCOUNT_ID"),
    workersAiToken: loadVar("WORKERS_AI_API_TOKEN"),
  });

  console.log(
    `Embedding '${profile}' policies for org '${orgId}' using provider '${embedder.mode}'...`,
  );

  const docs = loadPolicyDocs(profile);
  const client = new Client({ connectionString });
  client.on("error", (err) => console.error("Embed client error:", err));
  await client.connect();

  try {
    await client.query("BEGIN");
    await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [orgId]);

    for (const doc of docs) {
      const rules = splitPolicyIntoRules(doc.markdown);
      const vectors = await embedder.embed(rules.map((r) => r.content));

      await client.query(
        `INSERT INTO public.policy_documents (org_id, document_id, title, source_name, version, updated_at)
         VALUES ($1, $2, $3, $4, 1, now())
         ON CONFLICT (org_id, document_id) DO UPDATE SET
           title = EXCLUDED.title,
           source_name = EXCLUDED.source_name,
           version = public.policy_documents.version + 1,
           updated_at = now()`,
        [orgId, doc.documentId, doc.title, doc.sourceName],
      );

      await client.query(
        `DELETE FROM public.policy_passages WHERE org_id = $1 AND document_id = $2`,
        [orgId, doc.documentId],
      );

      for (let i = 0; i < rules.length; i++) {
        await client.query(
          `INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding)
           VALUES ($1, $2, $3, $4, $5::vector(1024))`,
          [
            orgId,
            doc.documentId,
            rules[i].line,
            rules[i].content,
            toPgVectorLiteral(vectors[i]),
          ],
        );
      }

      console.log(`  Stored ${rules.length} rule passages for ${doc.documentId}.`);
    }

    // Also embed all product descriptions for this orgId
    const { rows: products } = await client.query<{
      product_id: string;
      name: string;
      description: string;
    }>(
      `SELECT product_id, name, COALESCE(description, name) AS description
       FROM public.products WHERE org_id = $1 ORDER BY product_id ASC`,
      [orgId],
    );

    if (products.length > 0) {
      const prodTexts = products.map((p) => `${p.name}: ${p.description}`);
      const prodVecs = await embedder.embed(prodTexts);
      for (let i = 0; i < products.length; i++) {
        await client.query(
          `UPDATE public.products
           SET description_embedding = $1::vector(1024)
           WHERE org_id = $2 AND product_id = $3`,
          [toPgVectorLiteral(prodVecs[i]), orgId, products[i].product_id],
        );
      }
      console.log(`  Embedded ${products.length} product descriptions.`);
    }

    await client.query("COMMIT");
    console.log("Embedding run complete.");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    await client.end().catch(() => undefined);
  }
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCliEntry) {
  main().catch((err) => {
    console.error("Embed script failed:", err);
    process.exit(1);
  });
}
