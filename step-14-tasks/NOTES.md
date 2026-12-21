# Step 14 notes: Long-Running Work with Tasks

Live server: https://learn-mcp-step-14.techbitz-ai-solutions-2.workers.dev/mcp
Route: FDE Hackathon
Hours: total about 6

## What I built and how to run it

- `generate_sales_report` starts the step 13 report Workflow. With a client that supports MCP Tasks it returns a task (handle = Workflow instance ID) that the client follows with `tasks/get`, answers with `tasks/update` and stops with `tasks/cancel`. Without Tasks it returns a `run_id` for `get_report_status`.
- A report over a year asks for confirmation first: an elicitation form through `tasks/update` with Tasks, or a second call with `confirm_long_period: true` without it.
- A TaskStatus widget shows progress, the confirmation wait, cancellation and the finished totals.
- `start_sales_report` and `get_report_status` from step 13 are unchanged, as the fallback.
- Run it: `npm run typecheck`, `npm test` (`test/tasks.test.ts` covers the task flow), `npm run dev`, `npm run deploy`.

## Client support for Tasks

- From the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix), checked 2026-12-21: the Tasks cells for Claude (web, Desktop, Code) and ChatGPT are blank (not supported yet).
- **Claude (Northwind Retail):** a Jan to Jun 2026 report and an 18-month report both finished. The 18-month one asked for confirmation through the `confirm_long_period` fallback, not a Tasks form, so Claude used the fallback path. I then approved it. Screenshots: `claude.png`, `claude-18-month-approved.png`.
- **ChatGPT (Riverside Supplies):** `start_sales_report` and `get_report_status` worked, and the 2026 report reached awaiting approval. Screenshots: `chatgpt.png`, `chatgpt-report-awaiting-approval.png`.
- The Tasks path itself is proven by the tests: task handle, `tasks/get`, `tasks/update`, `tasks/cancel`, and isolation.

## My decisions

### Second Cloudflare account for step 14 onward

- **Decision (2026-12-21):** step 14 deploys to a second free Cloudflare account. The first account is at its free limits (10 of 10 D1 databases, 10 of 10 Hyperdrive configs), and steps 01 to 13 stay deployed there, untouched, until they are graded (SUBMITTING.md section 5).
- **How the account is chosen:** a `cf` auth profile (`step14-account`) bound only to `step-14-tasks/` with `cf auth activate`. The binding is stored in the CLI's own config on my computer, not in the repo. Every other step folder keeps the `default` profile (the first account). No API token is stored in the repo or in an env file.
- **Step 14's own resources, in the second account:** Worker `learn-mcp-step-14`, D1 `learn-mcp-step-14-auth` (`db894bf0-468b-4ee8-9742-a6907773369a`), KV `learn-mcp-step-14-config` (`f859cc1db349414699303b23abd18136`), queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`, Workflow `learn-mcp-step-14-sales-report`, and Hyperdrive configs `learn-mcp-step-14-db` (`107fa08ce6864eca871048feb002f94f`) and `learn-mcp-step-14-tenant-northwind` (`04dc28a363154f4dafec220680f0ec10`), both as `stockroom_connector` with caching off.
- **Neon, still shared:** Neon is at 10 of 10 branches, so there is no `step-14` branch. The Hyperdrive configs point at the shared project's `step-11` branch (steps 11 to 13) and Northwind's `step-10` branch. Any Neon migration in step 14 must stay additive so the deployed steps keep working.
- **Connector passwords:** not reset. I did not run `db:connector-password`; the Hyperdrive configs use the existing connector strings, created in my own terminal.
- **Sign-in is new:** a fresh D1 means new users and company IDs, so I signed up again with two emails and registered the new companies in the shared `tenants` table. Steps 11 to 13's companies are unchanged.
- **Env files:** copied by a script that printed only true/false checks, with a freshly generated `BETTER_AUTH_SECRET`.
- **Compatibility date:** `2026-12-20`, today's date in UTC.

### Tasks design

- **Task handle = Workflow instance ID = `report_runs.run_id`.** Nothing is kept in the Worker's memory; `tasks/get` reads the run's row in Neon and the engine's status.
- **Ownership:** `tasks/get`, `tasks/update` and `tasks/cancel` look up the run inside the caller's company (row-level security) and also require that the caller started it. Another company's task, another user's task and a missing one all get the same `-32602 Failed to retrieve task: Task not found`.
- **No new statuses in Neon:** step 13 reads the same tables, so a cancelled run is stored as `refused` with `current_step = 'cancelled'`, and the confirmation wait as `running` with its own step name.
- **Completed means the report is saved;** publishing still needs an admin's `approve_report`.
- **Confirmation over a year:** the Workflow waits with `step.waitForEvent` (1 day), then re-checks that the answer came from the starter and that they are still a member; if not, it cancels with the reason.
- **Cancel** records the reason and terminates the Workflow run.

### Migration 0013

- `0013_long_report_periods.sql` is additive: it only widens the period check on `report_runs` from 367 to 1,100 days, so 18-month reports fit. No table, column or status is added or removed. It is applied on the shared `step-11` branch and Northwind's `step-10` branch.

### Companies

- Northwind Retail (the first sign-up) is on the enterprise tier (`HYPERDRIVE_TENANT_NORTHWIND`); Riverside Supplies (the second) is on the shared tier. Each has 140 sample orders.

### Tests

- Typecheck passes. Every test file passes on its own, including `test/tasks.test.ts` (7 tests). A full run on a busy machine can hit 5-second timeouts; those are timing, not code, problems.
- The sign-in page now explains an expired sign-in link (it lasts 10 minutes) instead of "Something went wrong".

## Reflection

- **What I learned:** Tasks is the standard MCP way to track long work: a call returns a task handle, and the client checks it with tasks/get, while my Cloudflare Workflow still does the actual work behind it. Every task lookup and cancel checks that the task belongs to the caller's company and user.
- **Hard, and how I got past it:** My first Cloudflare account hit its free limits, and no earlier step was graded yet, so I made a second free account for step 14 and linked it only to this step's folder. My first sign-up failed because the sign-in link expires after 10 minutes, so I connected again and finished quickly.
- **Next, on my own:** I want to learn MCP events in step 15 and see how a server can tell the client when something changes.
