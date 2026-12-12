-- Migration 005: Create a least-privilege connector role (`mcp_connector`) with
-- NOBYPASSRLS and revoke dangerous privileges (schema DDL, TRUNCATE, staging).
-- Never create the runtime connector role through the Neon Console/API because
-- console roles belong to `neon_superuser` and hold BYPASSRLS.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mcp_connector') THEN
    CREATE ROLE mcp_connector
      WITH LOGIN
      NOBYPASSRLS
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  ELSE
    ALTER ROLE mcp_connector
      WITH LOGIN
      NOBYPASSRLS
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  END IF;
END
$$;

-- Lock down schema creation and legacy staging tables.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA staging FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.schemata WHERE schema_name = 'staging') THEN
    EXECUTE 'REVOKE ALL ON ALL TABLES IN SCHEMA staging FROM mcp_connector';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO mcp_connector;

-- Least-privilege table permissions: read catalog/sales tables, write orders/lines only.
REVOKE ALL ON public.schema_migrations FROM PUBLIC, mcp_connector;
REVOKE ALL ON public.categories, public.customers, public.products, public.orders, public.order_items
  FROM PUBLIC, mcp_connector;

GRANT SELECT ON public.categories, public.customers, public.products, public.orders, public.order_items
  TO mcp_connector;
GRANT INSERT, UPDATE ON public.orders, public.order_items
  TO mcp_connector;

-- Row-level security does not protect against TRUNCATE; revoke TRUNCATE from both
-- the connector role and the current owner role.
REVOKE TRUNCATE ON public.categories, public.customers, public.products, public.orders, public.order_items
  FROM PUBLIC, mcp_connector, CURRENT_USER;

-- Prevent mcp_connector from executing any schema-defined functions added later by default.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC, mcp_connector;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE TRUNCATE ON TABLES FROM PUBLIC, mcp_connector;
