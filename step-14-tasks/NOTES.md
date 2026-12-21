# Step 14 notes: Long-Running Work with Tasks

Live server: https://learn-mcp-step-14.techbitz-ai-solutions-2.workers.dev/mcp   (not deployed yet)
Route: <keep one: Semester edition / On my own / FDE Hackathon>
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

<your words, once the step is built>

## My decisions

### Second Cloudflare account for step 14 onward

- **Decision (2026-12-21):** step 14 deploys to a second free Cloudflare account. The first account is at its free limits (10 of 10 D1 databases, 10 of 10 Hyperdrive configs), and steps 01 to 13 stay deployed there, untouched, until they are graded (SUBMITTING.md section 5).
- **How the account is chosen:** a `cf` auth profile (`step14-account`) bound only to `step-14-tasks/` with `cf auth activate`. The binding is stored in the CLI's own config on my computer, not in the repo. Every other step folder keeps the `default` profile (the first account). No API token is stored in the repo or in an env file. Checked after `cf auth activate`: step 13's folder and step 14's folder report different accounts.
- **Step 14's own resources, in the second account:** Worker `learn-mcp-step-14`, D1 `learn-mcp-step-14-auth`, KV `learn-mcp-step-14-config`, queues `learn-mcp-step-14-order-imports` and `learn-mcp-step-14-order-imports-dlq`, Workflow `learn-mcp-step-14-sales-report`, and Hyperdrive configs `learn-mcp-step-14-db` and `learn-mcp-step-14-tenant-northwind`. Created on 2026-12-21 from this folder (so on the second account): D1 `learn-mcp-step-14-auth` (`db894bf0-468b-4ee8-9742-a6907773369a`, auth migration 0001 applied locally and remotely), KV `learn-mcp-step-14-config` (`f859cc1db349414699303b23abd18136`) and both queues. Hyperdrive configs, created with `npm run hyperdrive:create` in my own terminal and checked with `cf hyperdrive list`: `learn-mcp-step-14-db` (`107fa08ce6864eca871048feb002f94f`) and `learn-mcp-step-14-tenant-northwind` (`04dc28a363154f4dafec220680f0ec10`), both on the second account only (the first account still has its 10 configs and none named step-14), both as `stockroom_connector` on Neon's direct host with caching off, each pointing at the same host as its env file. The Workflow is created by the first deploy.
- **Neon, still shared:** the two new Hyperdrive configs point at the same branches as before: the shared project's `step-11` branch (steps 11 to 13) and Northwind's `step-10` branch (steps 10 to 13). Neon is still at 10 of 10 branches, so there is no `step-14` branch. Any Neon migration step 14 adds must stay additive so the deployed steps keep working.
- **Connector passwords:** not reset. I did not run `db:connector-password`. The Hyperdrive configs are created from the existing connector strings in `.dev.vars.step-14` (copied from step 13's `.dev.vars.step-13`) and `.dev.vars.tenant-northwind`, using `npm run hyperdrive:create` in my own terminal, because the request holds a password.
- **Sign-in is new:** a fresh D1 database means new users and new company IDs. Before the companies can use their data, I sign up again and register the new companies in the shared `tenants` table (`npm run tenant:register`). That only adds rows: steps 11 to 13's companies are unchanged.
- **Env files:** copied by a script that printed only true/false checks. `.dev.vars` got a freshly generated `BETTER_AUTH_SECRET`, different from step 13's. No value was shown in the chat.
- **Compatibility date:** `2026-12-20`, today's date in UTC. My local date was already 2026-12-21, which the test runtime rejects as a future date.

### Tests after the copy

- Typecheck passed. A full `npm test` run on a loaded machine had timeouts (5-second test limits) in several files. Each of those files passed when run on its own (84 tests). These were timing problems, not code problems.

### Tasks design (instructions 2 to 5)

- **Task handle = Workflow instance ID = `report_runs.run_id`.** Nothing about a task is kept in the Worker's memory; `tasks/get` reads the run's row in Neon (and the engine's status, in case a run died without recording why).
- **Ownership:** `tasks/get`, `tasks/update` and `tasks/cancel` look up the run inside the caller's company (row-level security) and also require that the caller started it. Another company's task, another user's task, a malformed ID and a missing one all get the spec's `-32602 Failed to retrieve task: Task not found`.
- **No new statuses in Neon.** Step 13 (deployed, on the same tables) validates `status` against its own six values, so step 14 stores a cancelled run as `refused` with `current_step = 'cancelled'`, and the "waiting for confirmation" state as `running` with that step name. `tasks/get` maps these to `cancelled` and `input_required`.
- **Completed means the report is saved.** The task's result is the saved report. Publishing still needs an admin's `approve_report`, as in step 13.
- **Confirmation over a year:** the Workflow waits with `step.waitForEvent` (1 day). `tasks/update` sends the answer, with the user taken from the request's verified token. The Workflow then re-checks that the answer came from the starter and that they are still a member; if not, it cancels with the reason.
- **Clients without Tasks:** `generate_sales_report` starts the same run and returns a `run_id` for `get_report_status`. A period over a year needs a second call with `confirm_long_period: true` after the user says yes. `start_sales_report` and `get_report_status` are unchanged.
- **Progress:** Tasks has no progress field, so `statusMessage` carries the current step and the orders read so far.
- **Migration `0013_long_report_periods.sql`** (additive, not applied to Neon yet): it only widens the period check on `report_runs` from 367 to 1,100 days. Applied to the local test databases only.

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
