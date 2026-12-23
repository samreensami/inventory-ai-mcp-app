import { describe, expect, it } from "vitest";
import { ownerSql, withConnectorNoTenant } from "./owner-db";

// The database's own settings, read from Postgres's catalog: who the Worker
// connects as, what that role may do, and that row-level security is forced
// on every table that holds company rows. These run against this run's local
// test database, which has the same migrations as your Neon branches.

const CONNECTOR = "stockroom_connector";

describe("the Worker's database role", () => {
  it("is stockroom_connector, on this run's own test database", async () => {
    const [who] = await withConnectorNoTenant(async (client) => (await client.query("SELECT current_user, current_database() AS db")).rows);
    expect(who.current_user).toBe(CONNECTOR);
    expect(who.db).toMatch(/^learn_mcp_test_/);
  });

  it("has no BYPASSRLS, and no superuser, role, database or replication powers", async () => {
    const [role] = await ownerSql(
      `SELECT rolbypassrls, rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolcanlogin
       FROM pg_roles WHERE rolname = $1`,
      [CONNECTOR],
    );
    expect(role).toEqual({
      rolbypassrls: false,
      rolsuper: false,
      rolcreaterole: false,
      rolcreatedb: false,
      rolreplication: false,
      rolcanlogin: true,
    });
  });

  it("can read the business tables and insert orders, and nothing else", async () => {
    const tables = [
      "categories",
      "customers",
      "products",
      "orders",
      "order_items",
      "staging.flat_sales",
      "staging.order_lines_1nf",
      "staging.orders_2nf",
      "staging.products_2nf",
      "staging.order_lines_2nf",
      "schema_migrations",
      "tenants",
      "company_settings",
      "policy_documents",
      "policy_passages",
      "company_playbooks",
      "imports",
      "import_rows",
      "report_runs",
      "report_parts",
      "reports",
      "event_outbox",
      "company_event_settings",
      "audit_log",
    ];
    const kinds = ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"];
    const rows = await ownerSql<{ table: string; privilege: string }>(
      `SELECT t AS table, k AS privilege
       FROM unnest($2::text[]) AS t, unnest($3::text[]) AS k
       WHERE has_table_privilege($1, t, k)
       ORDER BY 1, 2`,
      [CONNECTOR, tables, kinds],
    );
    expect(rows.map((r) => `${r.table} ${r.privilege}`)).toEqual([
      // Step 16: records can be added, and nothing else, not even read.
      "audit_log INSERT",
      "categories SELECT",
      // Step 15: the monthly sales target, read with the settings and written by admins.
      "company_event_settings INSERT",
      "company_event_settings SELECT",
      "company_event_settings UPDATE",
      // Step 10: the playbook is read by members (its skill) and written by admins (the tool checks the role).
      "company_playbooks INSERT",
      "company_playbooks SELECT",
      "company_playbooks UPDATE",
      // Step 7: settings are read by members and written by admins (the tool checks the role).
      "company_settings INSERT",
      "company_settings SELECT",
      "company_settings UPDATE",
      "customers SELECT",
      // Step 15: outbox rows are inserted and read; only published_at is updated (a column grant).
      "event_outbox INSERT",
      "event_outbox SELECT",
      // Step 12: an import's rows are inserted once and never changed; the import itself is inserted and its status updated.
      "import_rows INSERT",
      "import_rows SELECT",
      "imports INSERT",
      "imports SELECT",
      "imports UPDATE",
      "order_items INSERT",
      "order_items SELECT",
      "orders INSERT",
      "orders SELECT",
      // Step 8: replacing a document (add_policy_document and npm run embed)
      // deletes and inserts its passages, and inserts or updates the document.
      "policy_documents DELETE",
      "policy_documents INSERT",
      "policy_documents SELECT",
      "policy_documents UPDATE",
      "policy_passages DELETE",
      "policy_passages INSERT",
      "policy_passages SELECT",
      // (Step 8 also grants UPDATE on products' three embedding columns only:
      // a column grant, checked in test/search-schema.test.ts.)
      "products SELECT",
      // Step 13: runs, pages and reports are inserted, upserted and read; never deleted.
      "report_parts INSERT",
      "report_parts SELECT",
      "report_parts UPDATE",
      "report_runs INSERT",
      "report_runs SELECT",
      "report_runs UPDATE",
      "reports INSERT",
      "reports SELECT",
      "reports UPDATE",
      "staging.flat_sales SELECT",
      // Step 7: its own company's placement. (Its INSERT is on org_id only,
      // a column grant, so has_table_privilege doesn't list it: see test/tenancy/router.test.ts.)
      "tenants SELECT",
    ]);
  });

  it("can't create anything in either schema", async () => {
    const [can] = await ownerSql(
      `SELECT has_schema_privilege($1, 'public', 'CREATE') AS public, has_schema_privilege($1, 'staging', 'CREATE') AS staging,
              has_database_privilege($1, current_database(), 'CREATE') AS database`,
      [CONNECTOR],
    );
    expect(can).toEqual({ public: false, staging: false, database: false });
  });
});

describe("row-level security", () => {
  // Every table with an org_id column, found from the catalog, so a table
  // added by a later migration is checked without anyone editing this test.
  const COMPANY_TABLES = `
    SELECT c.oid, c.oid::regclass::text AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid AND a.attname = 'org_id' AND NOT a.attisdropped
    WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r'`;

  it("is enabled AND forced on every table that has an org_id", async () => {
    const tables = await ownerSql<{ table: string; enabled: boolean; forced: boolean }>(
      `SELECT "table", enabled, forced FROM (${COMPANY_TABLES}) t ORDER BY 1`,
    );
    // 10 from step 6, tenants and company_settings (step 7), policy_documents and policy_passages (step 8),
    // company_playbooks (step 10), imports and import_rows (step 12), report_runs, report_parts and reports (step 13),
    // event_outbox and company_event_settings (step 15), audit_log (step 16)
    expect(tables.length).toBe(23);
    expect(tables.filter((t) => !t.enabled || !t.forced).map((t) => t.table)).toEqual([]);
  });

  it("has one policy per table, for every role, checking the company on reads (USING) and writes (WITH CHECK)", async () => {
    const policies = await ownerSql<{ table: string; policies: number; roles: string; qual: string; with_check: string }>(
      `SELECT t.table, count(p.polname)::int AS policies,
              string_agg(DISTINCT array_to_string(p.polroles::regrole[], ','), ';') AS roles,
              string_agg(pg_get_expr(p.polqual, p.polrelid), ';') AS qual,
              string_agg(pg_get_expr(p.polwithcheck, p.polrelid), ';') AS with_check
       FROM (${COMPANY_TABLES}) t LEFT JOIN pg_policy p ON p.polrelid = t.oid
       GROUP BY t.table ORDER BY 1`,
    );
    const expected = "(org_id = current_setting('app.tenant_id'::text, true))";
    for (const p of policies) {
      expect(p, p.table).toEqual({ table: p.table, policies: 1, roles: "-", qual: expected, with_check: expected });
    }
  });
});

describe("the gaps row-level security doesn't cover (book lesson 19.10)", () => {
  it("no SECURITY DEFINER function in our schemas (it would run with its owner's rights)", async () => {
    const rows = await ownerSql(
      `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'staging') AND p.prosecdef`,
    );
    expect(rows).toEqual([]);
  });

  it("no materialized view, and no view that isn't security_invoker (both read as their owner)", async () => {
    const rows = await ownerSql(
      `SELECT c.oid::regclass::text AS name, c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname IN ('public', 'staging')
         AND (c.relkind = 'm' OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)))`,
    );
    expect(rows).toEqual([]);
  });

  it("nobody may TRUNCATE a company table, not even its owner (TRUNCATE ignores row-level security)", async () => {
    // Read the owner's entry in each table's access list: a superuser owner
    // would pass has_table_privilege anyway, so check what was granted.
    const rows = await ownerSql<{ table: string }>(
      `SELECT c.oid::regclass::text AS table
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
       WHERE n.nspname IN ('public', 'staging') AND c.relkind = 'r' AND c.relname <> 'schema_migrations'
         AND acl.privilege_type = 'TRUNCATE'`,
    );
    expect(rows).toEqual([]);
  });
});
