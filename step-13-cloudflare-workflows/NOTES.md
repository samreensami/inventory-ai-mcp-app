**Live MCP URL:** https://learn-mcp-step-13.techbitz-ai-solutions.workers.dev/mcp

# Step 13 notes: Durable Jobs with Cloudflare Workflows

Route: FDE Hackathon
Hours: total about 5

## What I built and how to run it

- **`generate_sales_report` Workflow** (`SalesReportWorkflow`, `src/reports/workflow.ts`): declared with `exports.workflow({ name: "learn-mcp-step-13-sales-report" })` and bound as `SALES_REPORT` with `bindings.workflow`. Its steps have fixed names:
  - `read orders page N`: 500 orders per page. Saves only the page's totals in `report_parts` and returns `{ page, orders, next cursor }`, never the rows.
  - `compute totals`: adds the pages up into `reports` with an upsert on the run ID, then marks the run awaiting approval.
  - `wait for approval`: `step.waitForEvent`, with a 7-day timeout. If no admin approves in time, the run ends as expired.
  - `publish`: re-checks that the approver is still an admin and the starter still a member. If not, it ends the run as refused with the reason and doesn't publish.
- **Retries:** each step retries up to 5 times, starting 10 s apart and growing. Every step is safe to run twice: pages are upserted on `(org_id, run_id, page_no)` and the report on `(org_id, run_id)`.
- **Tenant envelope:** each run gets `{ orgId, userId, requestId }` as its params. Every step re-checks it, then runs its queries through the tenant router.
- **`start_sales_report`**: records the run, starts the Workflow, and returns the run ID straight away. Annotations: not read-only, not destructive, not idempotent.
- **`get_report_status`**: returns the status, the current step, any error with what to do next, and a short summary once the report is built. Another company's run gets "not found". Annotations: read-only, idempotent.
- **`approve_report`**: admins only, and needs the `company:admin` scope. It sends the approval event, after checking in the company's own database that the run belongs to it. Annotations: not read-only, not destructive, idempotent.
- **Run:** `npm run dev`, `npm run typecheck`, `npm test` (538 tests, including `test/reports.test.ts`), `npm run db:migrate:all`, `npm run deploy`.

## Tests in Claude and ChatGPT

| | Claude (Northwind Retail, enterprise tier) | ChatGPT (Riverside Supplies, shared tier) |
| --- | --- | --- |
| Started | 2026 report, run `8712725b-…` | 2026 report, run `8dd50f0d-…` |
| Waiting for approval | 128 orders, revenue 2,238,380.00; best month July; top product Sunflower Oil 5L; top customer Karachi Foods | the same figures (both companies have the same sample data), with monthly, product and customer tables |
| Approved | approved, then status checked: published | approval sent; published when status was checked again |
| Isolation | | Riverside asked for Northwind's run `8712725b-…`: "not found" in Riverside Supplies |

In the automated tests (`test/reports.test.ts`), the approver is demoted between approval and publish, and the starter is removed between approval and publish. In both cases the report is not published and the run ends as refused. Other tests cover expiry, a page step that fails once and is retried, and refusing another company's run.

## Screenshots

- `claude.png`: Claude (Northwind) starts the 2026 report, gets the run ID, and checks until it waits for approval.
- `claude-status.png`: the summary waiting for approval, then the approval.
- `claude-approved.png`: approved, then status checked again: published.
- `chatgpt.png`: ChatGPT (Riverside) starts the 2026 report and gets the run ID.
- `chatgpt-status.png`: status ready for approval, with the totals and monthly sales.
- `chatgpt-status-2.png`: the same answer scrolled down: top products and customers, run ID, "Awaiting approval".
- `chatgpt-approved.png`: ChatGPT approves the report (approval sent).
- `chatgpt-isolation.png`: Riverside asks for Northwind's run and gets "not found".

## My decisions

### Neon and Hyperdrive: step 13 reuses step 11's branch

- **Decision (2026-12-20):** step 13 gets no Neon branch and no Hyperdrive config of its own, exactly like step 12. It binds the same configs:
  - `HYPERDRIVE` → `learn-mcp-step-11-db`, the shared project's `step-11` branch (scripts use `.dev.vars.step-13`, a copy of step 12's `.dev.vars.step-12`, so the same branch).
  - `HYPERDRIVE_TENANT_NORTHWIND` → `learn-mcp-step-10-tenant-northwind`, Northwind's `step-10` branch (`.dev.vars.tenant-northwind` is copied from step 12, so migrations reach the same branch Hyperdrive uses).
- **Why:** the Cloudflare account is at its limit of 10 Hyperdrive configs and the shared Neon project at 10 branches. Every config is in use by a live step, and I chose not to break a step that is still being graded.
- **What step 13 does get of its own:** Worker `learn-mcp-step-13`, D1 `learn-mcp-step-13-auth` (`ec21611f-175e-4fbf-aed0-fa940a87d488`, auth migrations applied locally and remotely; this is the account's 10th of 10 D1 databases), KV `learn-mcp-step-13-config` (`abd032d1d5014585b29686aec6658630`), queues `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` (created by hand before the deploy, so step 13 never takes step 12's messages), CI workflow `.github/workflows/step-13.yml`, and a new `BETTER_AUTH_SECRET`.
- **Env files:** copied from step 12 by a script that printed only true/false checks, with a freshly generated `BETTER_AUTH_SECRET` in `.dev.vars`. No value was shown in the chat.
- **Connector password:** I did not run `db:connector-password` on either reused branch. The step 10 and step 11 Hyperdrive configs hold the current connector passwords, and resetting them would break those deployed steps.
- **The rule this puts on step 13's migrations:** anything added to Neon (for example a `reports` table) lands on the `step-11` branch (deployed steps 11 and 12) and Northwind's `step-10` branch (deployed steps 10 to 12), so it must be **additive only**: no `ALTER`, `DROP` or `RENAME` of an existing table.
- **The cost:** the one-branch-per-step rule is broken for step 13 on both databases, and there is no free D1 slot left for step 14 until one is deleted (see `docs/costs-and-cleanup.md`).

### Migration 0012 on the reused branches

- `0012_sales_reports.sql` only creates `report_runs`, `report_parts` and `reports`, with forced row-level security, the usual `tenant_isolation` policy, `SELECT, INSERT, UPDATE` grants for `stockroom_connector`, and `TRUNCATE` revoked. It doesn't alter, rename or drop any existing table.
- Applied with `npm run db:migrate:all` to the shared `step-11` branch (deployed steps 11 and 12) and Northwind's `step-10` branch (deployed steps 10 to 12). Checked before testing: recorded on both, the 3 tables exist with forced row-level security, and the connector has its grants.
- Steps 10 to 12 don't have 0012, so their migration runners ignore it and their tools never touch the new tables.

### Queues created by hand before deploying

- The first `npm run deploy` failed because step 13's own queues didn't exist yet. I created `learn-mcp-step-13-order-imports` and `learn-mcp-step-13-order-imports-dlq` by hand and deployed again. Both are listed in the account, so step 13 never takes step 12's messages.

### Companies

- Northwind Retail (the first account to sign up) is registered on the enterprise tier (`HYPERDRIVE_TENANT_NORTHWIND`) and seeded on Northwind's `step-10` branch. Riverside Supplies (the second) is on the shared tier, seeded on the `step-11` branch. Each has 140 sample orders, 128 of them in 2026.

## Reflection

- **What I learned:** A Workflow runs a long job as named steps and saves each finished step, so if the Worker restarts the job continues from where it stopped instead of starting again. The tool only starts the run and gives back a run ID, and the model checks progress with a separate status tool. The publish step waits for an approval event and checks again that the approver is still an admin before it publishes.
- **Hard, and how I got past it:** My first deploy failed because step 13's own queues did not exist yet, so I created both queues by hand and deployed again. ChatGPT first connected with my first email again, so I disconnected it, added it back and signed up with my second email.
- **Next, on my own:** I want to learn MCP Tasks in step 14 and see how it makes this "start now, check later" pattern a standard part of MCP.
**Video:** https://youtu.be/tEeAeQcIj-g