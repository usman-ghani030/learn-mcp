import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { createAuthPlugins } from "./src/auth/config.js";

/**
 * Schema-only Better Auth configuration used by `npx auth generate` to produce
 * D1 SQL migrations in `migrations/`. Not imported by the Worker at runtime.
 */
export const auth = betterAuth({
  appName: "Stockroom MCP",
  baseURL: "http://localhost:8787",
  secret: "schema-generation-placeholder-secret-32chars",
  database: new DatabaseSync(":memory:"),
  emailAndPassword: {
    enabled: true,
  },
  plugins: createAuthPlugins({
    resourceUrl: "http://localhost:8787/mcp",
  }),
});
