# Step 11 notes: Durable Objects

Live server: https://learn-mcp-step-11.techbitz-ai-solutions.workers.dev/mcp   (not deployed yet)
Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

<to write>

## My decisions

### Hyperdrive: Northwind shares step 10's config

- **Decision (2026-12-18):** step 11 binds `HYPERDRIVE_TENANT_NORTHWIND` to step 10's existing Hyperdrive config, `learn-mcp-step-10-tenant-northwind` (ID `311e2d76d33949f4a706c82828513705`). It does not get its own `learn-mcp-step-11-tenant-northwind`. The shared tenant has its own new config, `learn-mcp-step-11-db` (ID `e38d2071e554435080b9d8e877da6886`), on the shared project's `step-11` branch.
- **Why:** the Cloudflare account hit its limit of 10 Hyperdrive configs. Creating `learn-mcp-step-11-db` used the last free slot, and the Northwind create failed. I checked which configs are in use, without changing anything: each of the other nine is bound by the version currently deployed for one of steps 06 to 10. Deleting any of them would break a step that is still live for grading, so I chose not to retire any step.
- **Why it is acceptable for this step:** step 11 adds no Neon migrations. Its new state (drafts and rate limits) lives in Durable Objects, not in Neon, so Northwind's `step-10` branch already has the schema step 11 needs.
- **The cost:** the one-branch-per-step rule is broken for Northwind only. Deployed step 10 and step 11 read and write the same Northwind data, so an order submitted from a step 11 draft also shows up in step 10's Northwind data. The Northwind `step-11` branch I created is not used by the deployed Worker. `.dev.vars.tenant-northwind` points at it, so scripts run with that file (`db:migrate:all`, `embed`) would change a branch the Worker doesn't read.
- **Tenant isolation is unchanged:** Northwind is still on its own Neon project and still reached only through its own binding, as `stockroom_connector` with row-level security forced. The shared companies still use only `HYPERDRIVE`. The change is which Northwind branch is used, not which company can see which data.
- **When to undo it:** the first later step that migrates Northwind's database needs its own Northwind config. Then a Hyperdrive slot has to be freed, for example by retiring an old step's config once that step is graded.

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
