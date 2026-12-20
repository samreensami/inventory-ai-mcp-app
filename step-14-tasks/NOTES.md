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

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
