**Live `/mcp` URL:** https://learn-mcp-step-06.techbitz-ai-solutions.workers.dev/mcp

# Step 06 notes: production data tools on Neon

## What changed from step 5

- The Worker reaches Neon only through **Hyperdrive** (`HYPERDRIVE` binding, config `learn-mcp-step-06-db`). It has no `DATABASE_URL` and never sees the owner role.
- It connects as **`stockroom_connector`**, a least-privilege role created by migration `0005_connector_role.sql`, with `NOBYPASSRLS`.
- **Row-level security** is enabled and forced on all ten tables that have an `org_id` (`0006_row_level_security.sql`).
- Every query runs inside **`forTenant(ctx, fn)`** (`src/db/tenant.ts`): one transaction, with the company set by `set_config('app.tenant_id', $1, true)`.
- Three new tools:
  - `list_orders`: filters and cursor pagination
  - `get_sales_summary`: totals by month, product or customer
  - `create_order`: validated, one transaction, needs the new `sales:write` scope
- Because of the new scope, reconnect the server in Claude and ChatGPT and allow "Record new sales orders" on the consent screen.

## Branches, roles and where each connection string lives

| Where | Neon branch | Role | Where the string is |
| --- | --- | --- | --- |
| Deployed Worker | `step-06` (production) | `stockroom_connector` | Inside the Hyperdrive config only (direct host, caching off) |
| `npm run dev` | `step-06-dev` | `stockroom_connector` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` in `.dev.vars`, passed to Wrangler by `scripts/dev.ts` |
| `db:migrate`, `db:seed`, `db:connector-password` | dev: `.dev.vars`; production: `.dev.vars.step-06` | Owner (`neondb_owner`) | `DATABASE_URL` in that git-ignored file |
| `npm test` | none: a throwaway local database | `stockroom_connector` for the Worker, `postgres` for setup | Built by `test/test-database.ts` |

- **Roles belong to each branch.** `step-06-dev` was branched from `step-06` before the role existed, so each branch got the role from its own migration run, with its own password from `npm run db:connector-password`. The passwords are only in the git-ignored files.
- **Why the role is made in SQL.** A role made in the Neon console joins `neon_superuser`, which has `BYPASSRLS` and would skip every policy. `test/privileges.test.ts` fails if `stockroom_connector` ever has `rolbypassrls`.
- **The owner bypasses row-level security on Neon.** `neondb_owner` is in `neon_superuser`, so `FORCE ROW LEVEL SECURITY` doesn't apply to it. That's why the Worker never uses it.
  - The seed script still sets the company per transaction, as `forTenant` does. It refuses to run as a role without `BYPASSRLS`, because it copies rows between two companies.
- **What the connector may do:**
  - `SELECT` on `categories`, `customers` and `products`
  - `SELECT, INSERT` on `orders` and `order_items`
  - `SELECT` on `staging.flat_sales`
  - Nothing else: no `UPDATE`, `DELETE`, `TRUNCATE` or `CREATE`, and no access to the other staging tables or `schema_migrations`

## What pooling changes

- **Before:** every tool call opened a brand-new TCP + TLS + Postgres login to Neon, several round trips, sometimes to a database that was asleep.
- **Now:** the Worker connects to Hyperdrive, inside Cloudflare's network, close to the Worker. Hyperdrive keeps warm connections to Neon and lends one for each transaction. Neon sees a few long-lived connections, not one per request.
- **The catch: a pooled connection is shared.** The next request, possibly another company's, can get the same server connection.
  - So the company is set with `set_config(..., true)`, which lasts for one transaction only, never with a session-wide `SET` (book lesson 19.9).
  - Afterwards `current_setting('app.tenant_id', true)` returns `''` on that connection, not NULL. `''` still matches no row, because every table has `CHECK (org_id <> '')`.
- **Hyperdrive gets Neon's direct host, not `-pooler`:** Hyperdrive does the pooling itself. My `.dev.vars.step-06` string used the pooled host, so `scripts/create-hyperdrive.ts` removes `-pooler` from it.
- **Query caching is off** (`--caching-disabled`). Hyperdrive's cache keys on the query text and its parameters. It can't see the company set by `set_config` earlier in the transaction, so `SELECT ... FROM orders` with the same text could hand one company the cached rows of another.

## The gaps row-level security doesn't cover (lesson 19.10)

- **The company in every key:** carried over from step 5. `org_id` is in every primary key, foreign key and `UNIQUE` rule.
- **Identical "not found":**
  - An unknown customer or product, and one that belongs to another company, give the same words, apart from the name you sent.
  - Row-level security hides the other company's row, so the two cases really are the same query result.
  - `test/tenant-isolation.test.ts` compares the two messages.
- **No `SECURITY DEFINER` function, no view that isn't `security_invoker`, no materialized view** in `public` or `staging`: checked from the catalog in `test/privileges.test.ts`.
- **No `TRUNCATE`** for either role. Migration 0005 removes it from the owner too, and the test reads each table's access list.
- **Hyperdrive caching off:** see above.
- **No rows in logs or errors:**
  - Logs keep only `error.message`. pg puts row values in `error.detail`, which is never logged.
  - Tools return fixed, safe messages.
  - The scripts never print a connection string or a password.

## Proving it: the data matrix and the query check

- **`test/privileges.test.ts`** checks the role, its exact rights, and that row-level security is enabled and forced on every table with an `org_id`.
  - The tables are found from the catalog, so a table added later is checked automatically.
  - Each policy must have both `USING` and `WITH CHECK` set to `org_id = current_setting('app.tenant_id', true)`.
- **`test/tenant-isolation.test.ts`** is the data matrix. Company B (Bravo Bazaar) acts against company A (Alpha Traders):
  - every table, inside `forTenant`
  - every table with no company set
  - writes for company A
  - every tool and every variant
  - It must find none of A's names, and must still find B's own.
- **`test/query-check.test.ts`** checks the queries themselves:
  - It runs every sales function with row-level security **off** (as the superuser) for an empty company, while other companies' data is in the same tables.
  - It reads every query text and requires `org_id = $1` in any query that reads a company table.

I planted each bug, ran the tests, and then removed it:

| Planted bug | Data matrix | Query check | Privileges test |
| --- | --- | --- | --- |
| 1. The `orders` policy's `WITH CHECK` set to `true` (temporary migration `0007`) | **Caught**: "can't insert an order ... for company A" failed, because the insert succeeded | Passed | **Caught**: the policy no longer matches |
| 2. `answer_business_question` running its query outside `forTenant` | **Caught**: "returns B's own data" failed, because with no company set the query saw nothing | Passed | Passed |
| 3. `top_customers` with no `org_id` filter | Passed: **can't catch it**, because row-level security still hid A's rows | **Caught** by both checks: run with row-level security off it returned "Alpha Traders", and its text has no `org_id = $1` | Passed |

Bug 2 fails closed here, because `set_config(..., true)` leaves nothing behind for a query outside the transaction. The matrix catches it as missing data, not as a leak. On a server that used a session-wide `SET`, the same bug would have shown the previous request's company.

Bug 3 is why the query check exists: row-level security hides a missing filter, so only a test that switches it off, or one that reads the SQL itself, can catch it. The static text check is cheap but shallow: it only checks queries listed in each module's exported query list, and it is satisfied by a single `org_id = $1` anywhere in the query. The run with row-level security off is the strong check.

## Pagination and the write tool

- **`list_orders`:**
  - Keyset pagination on `(order_date, order_id)`, newest first.
  - The cursor is base64url JSON holding the last order's date and ID, plus a fingerprint of the filters, so a cursor can't be reused with different filters.
  - It isn't signed: tampering can only move within your own company's rows.
  - Each page also reports how many orders match in all and their revenue.
- **`create_order`, in one `forTenant` transaction:**
  1. Lock the company's order numbers with `pg_advisory_xact_lock`.
  2. Find the customer by name or email, and the products by name, all under row-level security.
  3. Take the next `SO-` number.
  4. Insert the order.
  5. Insert the lines with `INSERT ... SELECT p.list_price`, so `unit_price` is today's price, copied in the same statement.
  - Any error rolls the whole order back. `test/orders.test.ts` throws after the order header is inserted and checks that nothing was saved.
  - Five orders created at the same time get five different numbers.

## How clients answered

Claude and free ChatGPT both paged through orders with the cursor, and each created an order: SO-1141 for Karachi Foods from Claude, and SO-1142 for Lahore Mart from ChatGPT, numbered by the server. ChatGPT's list showed the order Claude created, because both signed in to the same account. Screenshots: `claude.png` and `chatgpt.png`.

## Commands

```powershell
npm run dev
```

```powershell
npm run db:migrate -- --env-file .dev.vars.step-06
```

```powershell
npm run db:connector-password -- --env-file .dev.vars.step-06
```

```powershell
npm run hyperdrive:create -- --update 8ac23fa1a1c94adca64bae38ea77fe5a
```

- `npm run dev` uses the dev branch, as the connector.
- The second and third commands migrate production and give its connector a new password.
- Run the last one after any new production password, so Hyperdrive uses it.

`worker-configuration.d.ts` lists the names from `.dev.vars` (`DATABASE_URL`, `CONNECTOR_DATABASE_URL` and so on) because `wrangler types` reads that file. It holds names only, never values. The deployed Worker has none of them: only `HYPERDRIVE`, `AUTH_DB`, `BETTER_AUTH_URL` and the `BETTER_AUTH_SECRET` secret.

## Reflection

Learned: Row-level security lets the database itself keep each company's rows apart, even if a query has a bug, and Hyperdrive pools connections so many short requests don't exhaust Neon.

Hard: Keeping the connection strings apart (pooled for dev, direct for Hyperdrive) was confusing at first. Labelling each one by its branch name made it clear.

Next on my own: Learn how to write RLS policies myself and test them with a data matrix.
