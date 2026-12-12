import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_SHARED ??=
    process.env.TEST_DATABASE_URL ??
    "postgresql://USER:PASSWORD@localhost:5432/neondb";
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_ENTERPRISE ??=
    process.env.TEST_ENTERPRISE_DATABASE_URL ??
    "postgresql://USER:PASSWORD@localhost:5432/stockroom_enterprise";

  const migrationsPath = path.join(import.meta.dirname, "migrations");
  const migrations = await readD1Migrations(migrationsPath);

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "vitest-local-secret-at-least-32-bytes-long",
            EMBEDDING_MODE: "test",
            POLICY_SIMILARITY_THRESHOLD: "0.55",
            DATABASE_URL:
              process.env.TEST_DATABASE_URL ??
              "postgresql://USER:PASSWORD@HOST/neondb?sslmode=require",
            ...(process.env.TEST_ENTERPRISE_DATABASE_URL
              ? {
                  ENTERPRISE_DATABASE_URL:
                    process.env.TEST_ENTERPRISE_DATABASE_URL,
                }
              : {}),
          },
        },
      }),
    ],
    test: {
      testTimeout: 20000,
    },
  };
});
