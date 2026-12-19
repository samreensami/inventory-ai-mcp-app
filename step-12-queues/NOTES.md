**Live MCP URL:** https://learn-mcp-step-12.techbitz-ai-solutions.workers.dev/mcp (not deployed yet)

# Step 12 notes: Background Work with Queues

Route:
Hours:

## What I built and how to run it

<!-- In your own words, once the step is built. -->

## My decisions

### Neon and Hyperdrive: step 12 reuses step 11's branch

- **Decision (2026-12-19):** step 12 gets no Neon branch and no Hyperdrive config of its own. It binds the same configs as step 11:
  - `HYPERDRIVE` → `learn-mcp-step-11-db`, the shared project's `step-11` branch (scripts use `.dev.vars.step-12`, a copy of step 11's `.dev.vars.step-11`, so the same branch).
  - `HYPERDRIVE_TENANT_NORTHWIND` → `learn-mcp-step-10-tenant-northwind`, Northwind's `step-10` branch (`.dev.vars.tenant-northwind` is a copy of step 10's, so migrations reach the same branch Hyperdrive uses).
- **Why:** the Cloudflare account is at its limit of 10 Hyperdrive configs and the shared Neon project at 10 branches. Every config is bound by a live step, and I chose not to break a step that is still being graded.
- **What step 12 does get of its own:** Worker `learn-mcp-step-12`, D1 `learn-mcp-step-12-auth`, KV `learn-mcp-step-12-config`, queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`, and a new `BETTER_AUTH_SECRET`.
- **The rule this puts on step 12's migration:** `0011` (the imports tables) is applied to the shared `step-11` branch (deployed step 11) and Northwind's `step-10` branch (deployed steps 10 and 11), so it must be **additive only**:
  - only `CREATE TABLE` / `CREATE INDEX`, row-level security policies and grants for the new tables (`imports`, and a row table such as `import_rows`); no `ALTER`, `DROP` or `RENAME` of an existing table;
  - the idempotency key (import ID + row number) lives in the new table, not as new columns on `orders`, so steps 10 and 11's queries are untouched.
- **Why that is enough:** the migration runner (`scripts/migration-runner.ts`) only works through the files a step has. Steps 10 and 11 don't have `0011`, so its row in `schema_migrations` is ignored when they run, and their own migrations are skipped as already applied. Their `describe_schema` tool lists only the five sales tables (`SALES_TABLES`), so they don't even see the new ones.
- **As written (`db/migrations/0011_order_imports.sql`):** two `CREATE TABLE`s (`imports`, `import_rows`), one index, RLS enabled and forced with the usual `tenant_isolation` policy, `GRANT SELECT, INSERT, UPDATE ON imports` and `GRANT SELECT, INSERT ON import_rows` to `stockroom_connector`, and `REVOKE TRUNCATE`. No `ALTER`, `DROP` or `RENAME` of an existing table, and no foreign key into `orders`. Not yet applied to any Neon branch.
- **Connector password:** I did not run `db:connector-password` on either reused branch. The step 10 and step 11 Hyperdrive configs hold the current connector passwords, and resetting them would break those deployed steps.
- **The cost:** the one-branch-per-step rule is broken for step 12 on both databases. A later step that changes an existing table needs its own branch and config, so a Neon branch and a Hyperdrive slot must be freed first.

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
