import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

/**
 * Loads key=value pairs from `.dev.vars` if `DATABASE_URL` is not already in `process.env`.
 */
export function loadDatabaseUrl(baseDir: string = import.meta.dirname): string {
  if (process.env.DATABASE_URL) {
    return process.env.DATABASE_URL;
  }

  const devVarsPath = path.resolve(baseDir, "..", ".dev.vars");
  if (fs.existsSync(devVarsPath)) {
    const lines = fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) {
        continue;
      }
      const eq = trimmed.indexOf("=");
      if (eq === -1) {
        continue;
      }
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim();
      if (key === "DATABASE_URL" && val) {
        return val;
      }
    }
  }

  throw new Error(
    "DATABASE_URL is not set. Set it in step-05-relational-databases/.dev.vars or as an environment variable.",
  );
}

/**
 * Applies numbered SQL files in `db/migrations/` once in lexicographical order
 * inside individual transactions and records each applied filename.
 */
export async function runMigrations(connectionString: string): Promise<string[]> {
  const client = new Client({ connectionString });
  client.on("error", (err) => {
    console.error("Postgres migration client error:", err);
  });

  await client.connect();
  const appliedNow: string[] = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);

    const migrationsDir = path.join(import.meta.dirname, "migrations");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((file) => file.endsWith(".sql"))
      .sort();

    const { rows } = await client.query<{ filename: string }>(
      `SELECT filename FROM public.schema_migrations`,
    );
    const alreadyApplied = new Set(rows.map((row) => row.filename));

    for (const file of files) {
      if (alreadyApplied.has(file)) {
        continue;
      }

      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          `INSERT INTO public.schema_migrations (filename) VALUES ($1)`,
          [file],
        );
        await client.query("COMMIT");
        appliedNow.push(file);
        console.log(`Applied migration: ${file}`);
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    }
  } finally {
    await client.end().catch(() => {});
  }

  return appliedNow;
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCliEntry) {
  const url = loadDatabaseUrl();
  runMigrations(url)
    .then((applied) => {
      if (applied.length === 0) {
        console.log("All migrations are already up to date.");
      } else {
        console.log(`Finished applying ${applied.length} migration(s).`);
      }
    })
    .catch((err) => {
      console.error("Migration failed:", err);
      process.exit(1);
    });
}
