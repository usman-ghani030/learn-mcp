import path from "node:path";
import { Client } from "pg";
import { loadDatabaseUrl, loadVar } from "./migrate.js";

/**
 * Sets or rotates the password for the least-privilege `mcp_connector` role
 * without ever committing a password literal inside SQL migration files.
 */
export async function setConnectorPassword(
  ownerUrl: string,
  password: string,
): Promise<void> {
  if (!password || password.startsWith("replace-with-")) {
    throw new Error(
      "CONNECTOR_ROLE_PASSWORD is not configured. Set a strong password in step-06-neon-production/.dev.vars or env.",
    );
  }

  const client = new Client({ connectionString: ownerUrl });
  client.on("error", (err) => {
    console.error("Postgres role client error:", err);
  });

  await client.connect();
  try {
    const escaped = client.escapeLiteral(password);
    await client.query(`ALTER ROLE mcp_connector WITH LOGIN PASSWORD ${escaped}`);
    console.log("Updated password for role `mcp_connector`.");
  } finally {
    await client.end().catch(() => {});
  }
}

const isCliEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(import.meta.filename);

if (isCliEntry) {
  const ownerUrl = loadDatabaseUrl();
  const password = loadVar("CONNECTOR_ROLE_PASSWORD");
  if (!password) {
    console.error(
      "Set CONNECTOR_ROLE_PASSWORD in .dev.vars or environment variables first.",
    );
    process.exit(1);
  }
  setConnectorPassword(ownerUrl, password).catch((err) => {
    console.error("Failed to set connector password:", err);
    process.exit(1);
  });
}
