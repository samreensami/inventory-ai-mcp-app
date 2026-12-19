-- Step 6: the connector role, the least-privilege role the Worker uses.
--
-- Two roles from now on:
--   * the OWNER role (neondb_owner on Neon) owns the tables and runs these
--     migrations and the seed script. It never reaches the Worker.
--   * stockroom_connector, created here, is the only role the Worker
--     connects as (through Hyperdrive). It can read the business tables and
--     insert orders, and nothing else: no UPDATE, DELETE or TRUNCATE, no
--     CREATE, no schema changes, and no BYPASSRLS.
--
-- Why SQL and not the Neon console: a role made in the console, the API or
-- `neon roles create` joins neon_superuser, which has BYPASSRLS, so every
-- row-level security policy (0006) would be skipped for it. A role made with
-- CREATE ROLE gets only what we grant below.
--
-- No password here: this file is committed. scripts/connector-password.ts
-- generates one per branch (roles and passwords belong to each Neon branch)
-- and saves it to a git-ignored file.

DO $$
DECLARE
  existing pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO existing FROM pg_roles WHERE rolname = 'stockroom_connector';
  IF NOT FOUND THEN
    CREATE ROLE stockroom_connector
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
  -- Roles belong to the whole Postgres server, not one database, so the role
  -- may already exist (a second test database on your local Postgres). Use
  -- it only if it is still harmless; never quietly accept a powerful one.
  ELSIF existing.rolsuper OR existing.rolbypassrls OR existing.rolcreaterole
     OR existing.rolcreatedb OR existing.rolreplication THEN
    RAISE EXCEPTION 'stockroom_connector already exists with more power than it should have. Drop it, then migrate again.';
  END IF;
END $$;

-- The schemas: USAGE lets the role name a table; it grants nothing on the
-- table itself. PostgreSQL 15+ already denies CREATE on public to everyone;
-- saying it again keeps this file correct on any server.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
GRANT USAGE ON SCHEMA public TO stockroom_connector;
GRANT USAGE ON SCHEMA staging TO stockroom_connector;

-- Exactly what the tools need, table by table.
--   Reads: every tool.  Inserts: create_order (an order and its lines).
-- Inserting into a GENERATED ALWAYS AS IDENTITY column needs no right on its
-- sequence, so there is no sequence grant.
GRANT SELECT ON categories, customers, products TO stockroom_connector;
GRANT SELECT, INSERT ON orders, order_items TO stockroom_connector;
-- compare_designs reads the old spreadsheet. The in-between 1NF and 2NF
-- tables are a record of the normalization, and no tool reads them.
GRANT SELECT ON staging.flat_sales TO stockroom_connector;

-- Row-level security does not apply to TRUNCATE: it empties a table for
-- every company at once. The connector never had the right; take it from the
-- owner too, so even a mistaken script can't do it.
REVOKE TRUNCATE ON
  categories, customers, products, orders, order_items,
  staging.flat_sales, staging.order_lines_1nf, staging.orders_2nf,
  staging.products_2nf, staging.order_lines_2nf
FROM CURRENT_USER;
