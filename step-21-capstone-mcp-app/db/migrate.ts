import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

export function loadVar(
  name: string,
  baseDir: string = import.meta.dirname,
): string | undefined {
  const fromEnv = process.env[name]?.trim();
  if (fromEnv) return fromEnv;

  const devVarsPath = path.resolve(baseDir, "..", ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return undefined;

  for (const line of fs.readFileSync(devVarsPath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key === name && val) return val;
  }
  return undefined;
}

export function loadDatabaseUrl(baseDir: string = import.meta.dirname): string {
  const val = loadVar("DATABASE_URL", baseDir);
  if (!val || val.startsWith("postgresql://USER:PASSWORD@HOST/")) {
    throw new Error("DATABASE_URL is not configured in .dev.vars.");
  }
  return val;
}

export async function runMigrations(connectionString: string): Promise<string[]> {
  const client = new Client({ connectionString });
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
      .filter((f) => f.endsWith(".sql"))
      .sort();

    const { rows } = await client.query<{ filename: string }>(
      `SELECT filename FROM public.schema_migrations`,
    );
    const already = new Set(rows.map((r) => r.filename));

    for (const file of files) {
      if (already.has(file)) continue;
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
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      }
    }
  } finally {
    await client.end().catch(() => {});
  }
  return appliedNow;
}

const isCli =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCli) {
  runMigrations(loadDatabaseUrl())
    .then((applied) => {
      console.log(
        applied.length === 0
          ? "No pending migrations."
          : `Applied ${applied.length} migration(s).`,
      );
    })
    .catch((err) => {
      console.error("Migration failed:", err);
      process.exit(1);
    });
}
