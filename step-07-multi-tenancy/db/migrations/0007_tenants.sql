-- Step 7: which isolation tier each company is on, and which database holds
-- its business data (TENANCY.md sections 3 and 5).
--
-- Like every migration, this runs on EVERY tenant database, so the schema is
-- the same everywhere. Only the SHARED database's copy is ever read or
-- written: the tenant router (src/db/tenant.ts) always looks companies up
-- there, before it knows which database to use. In a dedicated database the
-- table just sits there with RLS on.

CREATE TABLE tenants (
  org_id           text        PRIMARY KEY CHECK (org_id <> ''),
  -- shared: the pool (shared tables + RLS). enterprise: a silo (its own Neon project).
  tier             text        NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  -- The Worker's Hyperdrive binding for this company's database. A name, never a
  -- connection string. The pattern matches the router's own check.
  database_binding text        NOT NULL DEFAULT 'HYPERDRIVE'
                               CHECK (database_binding ~ '^HYPERDRIVE(_TENANT_[A-Z0-9]+)?$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- A shared company uses the shared binding, and only a shared company does.
  CONSTRAINT tier_matches_binding CHECK ((tier = 'shared') = (database_binding = 'HYPERDRIVE'))
);

-- The same single policy as every other company table (migration 0006): a
-- request sees and writes only its own company's row.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The connector reads its own company's row on every request, and adds one
-- when a company is created (the afterCreateOrganization hook). It may name
-- ONLY the org_id column, so the defaults always make the row shared-tier:
-- nothing the Worker does can put a company on a dedicated database, or move
-- one. No UPDATE, no DELETE. Making a company enterprise is the owner's job,
-- by hand: `npm run tenant:register`.
GRANT SELECT ON tenants TO stockroom_connector;
GRANT INSERT (org_id) ON tenants TO stockroom_connector;

-- TRUNCATE ignores row-level security (see 0005).
REVOKE TRUNCATE ON tenants FROM CURRENT_USER;

-- Every company that already has data in this database is on the shared tier.
-- (The owner role skips RLS, so it sees every company here.) Companies made
-- from now on get their row from the hook.
INSERT INTO tenants (org_id)
SELECT org_id FROM staging.flat_sales
UNION SELECT org_id FROM customers
UNION SELECT org_id FROM orders
ON CONFLICT (org_id) DO NOTHING;
