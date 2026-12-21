# Step 15 notes: Events

Live server: (not deployed yet) https://learn-mcp-step-15.techbitz-ai-solutions-2.workers.dev/mcp
Route: FDE Hackathon

## My decisions

### Step 15 setup (instruction 1, 2026-12-21)

- **Copied from step 14** following "Copying a step" in AGENTS.md: source and config only (no README, NOTES, screenshots, `node_modules`, `.cloudflare`, `dist` or env files). Every `learn-mcp-step-14` name became `learn-mcp-step-15`, `.dev.vars.step-14` became `.dev.vars.step-15`, and CI is `.github/workflows/step-15.yml`, which watches `step-15-events/**`.
- **Second Cloudflare account, same profile:** the `step14-account` `cf` profile is now bound to `step-15-events/` too (`cf auth activate`). The binding lives in the CLI's config on my computer; no token is in the repo or any env file.
- **Step 15's own resources, in the second account:** Worker `learn-mcp-step-15`, D1 `learn-mcp-step-15-auth` (`3e11217d-6f1f-4b9b-97bd-fea4e0704777`, auth migrations applied locally and remotely), KV `learn-mcp-step-15-config` (`7c63d63dce084cc19e64deee5708683a`), queues `learn-mcp-step-15-order-imports` and `learn-mcp-step-15-order-imports-dlq`, and Workflow `learn-mcp-step-15-sales-report` (created on first deploy).
- **Hyperdrive reused, to save effort and stay under the free limit:** step 14's `learn-mcp-step-14-db` (`107fa08ce6864eca871048feb002f94f`, the shared project's `step-11` branch) and `learn-mcp-step-14-tenant-northwind` (`04dc28a363154f4dafec220680f0ec10`, Northwind's `step-10` branch), both as `stockroom_connector` with caching off. Hyperdrive configs carry no step-specific state, so sharing them is safe.
- **No new Neon branch:** Neon is at 10 of 10 branches. Steps 11 to 15 share the `step-11` branch and steps 10 to 15 share Northwind's `step-10` branch, so any Neon migration step 15 adds must stay additive.
- **Connector passwords:** not reset; `db:connector-password` was not run.
- **Env files:** copied by a script that printed only true/false checks. `.dev.vars` has a freshly generated `BETTER_AUTH_SECRET`; `.dev.vars.step-15` and `.dev.vars.tenant-northwind` are unchanged copies. All three are git-ignored.
- **Sign-in is new:** a fresh D1 means new users and company IDs, so I will sign up again and register the new companies in the shared `tenants` table before testing.
- **Compatibility date:** `2026-12-21`, today's date in UTC.
- **Still to do by hand before deploying:** run `npx cf workers secrets update BETTER_AUTH_SECRET` in my own terminal (from `step-15-events/`).

### Tests

- After the copy: `npm run typecheck` passes and `npm test` passes (26 files, 552 tests).
