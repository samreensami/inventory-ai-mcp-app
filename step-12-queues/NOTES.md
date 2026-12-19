**Live MCP URL:** https://learn-mcp-step-12.techbitz-ai-solutions.workers.dev/mcp

# Step 12 notes: Background Work with Queues

Route: FDE Hackathon
Hours: total about 4

## What I built and how to run it

- **`bulk_import_orders`** (`src/tools/bulk-import-orders.ts`): takes CSV text with the header `order_date,customer,product,quantity`, one order per row. It checks the header and the limits (1,000 rows, 100,000 characters, no unclosed quotes), records the import in Neon (`imports`), splits the rows into batches of 50, and sends them to `learn-mcp-step-12-order-imports`, each message in the step 7 tenant envelope. It answers straight away with an import ID. Annotations: not read-only, not destructive, not idempotent.
- **Queue consumer** (`queue()` in `src/index.ts`, `src/imports/consumer.ts`): the same Worker that serves `/mcp`. For each message it re-checks the envelope (current membership, role and placement), checks the import belongs to that company and user, then writes the orders through the tenant router with one savepoint per row. Bad rows are recorded in `import_rows` with a reason. Import ID + row number is the primary key, so a redelivered message creates no duplicate orders. Each message is acked or retried on its own; it is retried only when the database didn't answer.
- **Removed user:** the consumer writes no orders, stops the import, and records "membership revoked" on it and on every remaining row.
- **Dead-letter queue** `learn-mcp-step-12-order-imports-dlq`: its consumer marks a dead batch's rows failed, so the import still finishes.
- **`get_import_status`**: the signed-in user's own imports only. It returns counts, the first 10 failed rows and the 5 most common reasons, or lists the latest 5 imports when called with no ID.
- **Queue settings** (`cloudflare.config.ts`): batch size 10, wait up to 5 s, 3 retries 30 s apart, then the DLQ, at most 2 consumers at once.
- **Run:** `npm run dev`, `npm run typecheck`, `npm test` (507 tests, including `test/imports.test.ts`), `npm run db:migrate:all` (0011 on both databases), `npm run deploy`.

## Tests in Claude and ChatGPT

Same 12-row CSV (`sample-import.csv`) in both clients, with 3 rows meant to fail.

| | Claude (Northwind Retail, enterprise tier) | ChatGPT (Riverside Supplies, shared tier) |
| --- | --- | --- |
| Import started | `45b88254-…`, 12 rows, 1 batch | `88a571a0-…`, 12 rows, 1 batch |
| Result | finished: 9 imported, 3 failed | finished: 9 imported, 3 failed |
| Failed rows | 6 unknown customer, 8 unknown product, 10 future date | the same |
| Timing | finished by the first status check | still running on the first checks; finished after about a minute |
| Isolation | | Riverside asked for Northwind's import `45b88254-…`: "No import was found among your imports" |

ChatGPT's first status checks came in before the consumer's batch had run (the queue waits up to 5 s to fill a batch, then the worker starts). It showed "still running", and a later check had the result. Nothing was lost or duplicated.

## Screenshots

- `claude.png`: starting the import in Claude.
- `claude-status.png`: Claude's finished status, with the 3 failed rows and reasons.
- `chatgpt.png`: starting the import in ChatGPT.
- `chatgpt-running.png`: ChatGPT's first status check, still running (0 of 12).
- `chatgpt-status.png`: ChatGPT's finished status with the failed rows, then Riverside unable to see Northwind's import.

## Looking ahead: file uploads

Today the CSV travels as text inside the tool call, so it passes through the model's context and has to stay small (1,000 rows, 100,000 characters). Once clients support MCP's File Uploads extension:

- `bulk_import_orders` would first return an upload target: a short-lived pre-signed URL to Cloudflare R2, under a key built by the tenant helpers, e.g. `org:<orgId>:imports:<importId>.csv`, with the company and user taken from the verified token, never from input.
- The client would send the file straight to R2 over HTTPS, so the bytes never pass through the model, and the size limit could rise a lot.
- The import would then be started from the R2 object. The Worker would read and split the file in the background, so a large file isn't parsed inside a tool call. The messages, tenant envelope, consumer and `get_import_status` would stay the same.
- An R2 lifecycle rule would delete uploaded files after a few days, and the key's `org:<orgId>:` prefix would be checked before reading.

## My decisions

### Neon and Hyperdrive: step 12 reuses step 11's branch

- **Decision (2026-12-19):** step 12 gets no Neon branch and no Hyperdrive config of its own. It binds the same configs as step 11:
  - `HYPERDRIVE` → `learn-mcp-step-11-db`, the shared project's `step-11` branch (scripts use `.dev.vars.step-12`, a copy of step 11's `.dev.vars.step-11`, so the same branch).
  - `HYPERDRIVE_TENANT_NORTHWIND` → `learn-mcp-step-10-tenant-northwind`, Northwind's `step-10` branch (`.dev.vars.tenant-northwind` is a copy of step 10's, so migrations reach the same branch Hyperdrive uses).
- **Why:** the Cloudflare account is at its limit of 10 Hyperdrive configs and the shared Neon project at 10 branches. Every config is bound by a live step, and I chose not to break a step that is still being graded.
- **What step 12 does get of its own:** Worker `learn-mcp-step-12`, D1 `learn-mcp-step-12-auth`, KV `learn-mcp-step-12-config`, queues `learn-mcp-step-12-order-imports` and `learn-mcp-step-12-order-imports-dlq`, and a new `BETTER_AUTH_SECRET`.
- **The rule this puts on step 12's migration:** `0011` is applied to the shared `step-11` branch (deployed step 11) and Northwind's `step-10` branch (deployed steps 10 and 11), so it must be **additive only**: no `ALTER`, `DROP` or `RENAME` of an existing table, and the idempotency key lives in the new `import_rows` table, not as new columns on `orders`.
- **Why that is enough:** the migration runner (`scripts/migration-runner.ts`) only works through the files a step has. Steps 10 and 11 don't have `0011`, so its row in `schema_migrations` is ignored when they run. Their `describe_schema` tool lists only the five sales tables (`SALES_TABLES`), so they don't even see the new ones.
- **As written (`db/migrations/0011_order_imports.sql`):** two `CREATE TABLE`s (`imports`, `import_rows`), one index, RLS enabled and forced with the usual `tenant_isolation` policy, `GRANT SELECT, INSERT, UPDATE ON imports` and `GRANT SELECT, INSERT ON import_rows` to `stockroom_connector`, and `REVOKE TRUNCATE`. No foreign key into `orders`.
- **Applied (2026-12-20)** with `npm run db:migrate:all`: 1 applied, 10 already applied, on both databases. Both tables exist on both, with RLS forced and the connector's grants, and the existing orders are untouched.
- **Companies:** Northwind Retail is registered as enterprise (`HYPERDRIVE_TENANT_NORTHWIND`) and seeded on Northwind's `step-10` branch. Riverside Supplies is on the shared tier, seeded on the `step-11` branch. Each has the 140 sample orders.
- **Connector password:** I did not run `db:connector-password` on either reused branch. The step 10 and step 11 Hyperdrive configs hold the current connector passwords, and resetting them would break those deployed steps.
- **The cost:** the one-branch-per-step rule is broken for step 12 on both databases. A later step that changes an existing table needs its own branch and config, so a Neon branch and a Hyperdrive slot must be freed first.

## Reflection

- **What I learned:** I learned that a queue lets my tool reply right away with an import ID, while the real work happens later in the background. Because a message can arrive more than once, I save each row with the import ID and row number, so nothing gets added twice. The worker also checks again that the user is still in the company before it writes anything.
- **Hard, and how I got past it:** My Cloudflare and Neon accounts were already full, so I couldn't create a new database branch or Hyperdrive config. Instead of breaking an older step, I reused step 11's branch and step 10's Northwind config, and made sure the new migration only adds tables. In ChatGPT the status kept saying "still running" because it checked too quickly, so I waited a minute and asked again.
- **Next, on my own:** I want to learn Cloudflare Workflows in step 13 and understand when a job with ordered steps is a better fit than a queue.
