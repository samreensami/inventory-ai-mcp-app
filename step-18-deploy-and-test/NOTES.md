# Step 18 notes: Deploy and test

Live server (not deployed yet): https://learn-mcp-step-18.techbitz-ai-solutions-2.workers.dev/mcp
Route: FDE Hackathon

## My decisions

### Step 18 setup (instruction 1, 2026-12-27)

- **Copied from step 17** following "Copying a step" in AGENTS.md: source, config, the working documents (`ARCHITECTURE.md`, `OBSERVABILITY.md`, `SECURITY.md`, `TENANCY.md`), `evals/` and `verification/oracle.md`, which the tests read. Every `learn-mcp-step-17` name became `learn-mcp-step-18`, `.dev.vars.step-17` became `.dev.vars.step-18`, and CI is `.github/workflows/step-18.yml`, which runs in and watches `step-18-deploy-and-test`.
- **Not copied, because it is step 17's evidence:** `VERIFICATION.md`, the oracle results, the browser evidence and the screenshots. The results in `evals/CHECKLIST.md` were blanked.
- **Second Cloudflare account, same profile:** the `step14-account` `cf` profile is now bound to `step-18-deploy-and-test/` too. The binding lives in the CLI's config on my computer; no token is in the repo.
- **Step 18's own resources, in the second account:** D1 `learn-mcp-step-18-auth` (`b39346cb-8be2-475a-a22d-256c534ac54e`), KV `learn-mcp-step-18-config` (`eb207bc999cb4152a7f71527f2aa1c03`), and queues `learn-mcp-step-18-order-imports` and `learn-mcp-step-18-order-imports-dlq`. The Worker `learn-mcp-step-18` and Workflow `learn-mcp-step-18-sales-report` are created on the first deploy.
- **Hyperdrive reused:** step 14's `learn-mcp-step-14-db` (`107fa08ce6864eca871048feb002f94f`) and `learn-mcp-step-14-tenant-northwind` (`04dc28a363154f4dafec220680f0ec10`), both as `stockroom_connector` with caching off.
- **No new Neon branch:** Neon is at 10 of 10 branches. Steps 11 to 18 share the `step-11` branch and steps 10 to 18 share Northwind's `step-10` branch, so any Neon migration step 18 adds must stay additive. No Neon migration was run and no connector password was reset in this setup.
- **Env files:** copied by a script that printed no values. `.dev.vars` has a freshly generated `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY`; the others hold the same values as step 17. All are git-ignored.
- **Compatibility date:** `2026-12-22`, not today's date, because the pinned Workers runtime (`workerd` 1.20261208.1) supports dates only up to then.

### Still to do by hand

- Create the two production secrets in a git-ignored file, then approve the first deploy.
- Sign up with my two test emails and create the two companies, then approve registering Northwind's tier and loading the sample data and search data.
- Put the two new company IDs in `verification/oracle.md` ("Where I got the answers"): `npm run check:oracle` refuses any other company, and the file still has step 17's.
- Connect the new `/mcp` URL in Claude and ChatGPT.
- Decide in `plan.md` how staging and production get separate Neon databases, with Neon at 10 of 10 branches.

### Tests

- After the copy: `npm run typecheck` and the architecture check (18 rules) pass, and all 896 tests pass (49 files) in one local run.
