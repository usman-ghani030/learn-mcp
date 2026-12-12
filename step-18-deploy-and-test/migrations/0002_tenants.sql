-- Tenant registry in control-plane D1 AUTH_DB: maps each organization to
-- its isolation tier (`shared` | `enterprise`) and Hyperdrive/env binding name.
CREATE TABLE IF NOT EXISTS tenants (
  org_id TEXT PRIMARY KEY REFERENCES organization(id) ON DELETE CASCADE,
  tier TEXT NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  database_binding TEXT NOT NULL DEFAULT 'HYPERDRIVE_SHARED',
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
