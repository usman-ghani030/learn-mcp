import path from "node:path";
import { loadVar, runMigrations } from "./migrate.js";

interface MigrationTarget {
  label: string;
  connectionString: string;
}

/**
 * Collects every configured tenant database target (shared pool + dedicated
 * enterprise databases) so no database drifts behind in migrations.
 */
export function collectMigrationTargets(): MigrationTarget[] {
  const targets: MigrationTarget[] = [];
  const seen = new Set<string>();

  const addTarget = (label: string, raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.startsWith("postgresql://USER:PASSWORD@HOST/")) {
      return;
    }
    if (seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    targets.push({ label, connectionString: trimmed });
  };

  addTarget("shared (DATABASE_URL)", loadVar("DATABASE_URL"));
  addTarget("enterprise (ENTERPRISE_DATABASE_URL)", loadVar("ENTERPRISE_DATABASE_URL"));

  const extra = loadVar("TENANT_DATABASE_URLS");
  if (extra) {
    extra.split(",").forEach((entry, index) => {
      addTarget(`extra-tenant-${index + 1}`, entry);
    });
  }

  return targets;
}

/**
 * Applies pending migrations across all configured tenant databases in one run.
 */
export async function migrateAllTenants(): Promise<
  Array<{ label: string; applied: string[] }>
> {
  const targets = collectMigrationTargets();
  if (targets.length === 0) {
    throw new Error(
      "No valid database connection strings configured. Set DATABASE_URL (and optional ENTERPRISE_DATABASE_URL) in step-07-multi-tenancy/.dev.vars or env.",
    );
  }

  const results: Array<{ label: string; applied: string[] }> = [];
  for (const target of targets) {
    console.log(`\n=== Migrating ${target.label} ===`);
    const applied = await runMigrations(target.connectionString);
    results.push({ label: target.label, applied });
    console.log(
      applied.length === 0
        ? `[${target.label}] already up to date.`
        : `[${target.label}] applied ${applied.length} migration(s).`,
    );
  }
  return results;
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCliEntry) {
  migrateAllTenants().catch((err) => {
    console.error("Multi-tenant migration failed:", err);
    process.exit(1);
  });
}
