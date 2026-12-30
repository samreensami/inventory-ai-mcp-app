# Step 18 notes: Deploy and test

Live server (production): https://learn-mcp-step-18.techbitz-ai-solutions-2.workers.dev/mcp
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

### Plan and environments (instructions 2 and 3, 2026-12-28)

- **I approved `plan.md`** with its four recommendations: two new Neon projects for staging, production keeps the shared Neon branches, no custom domain yet, and evals by hand.
- **One table, `environments.ts`,** holds every name and ID that differs between staging and production. `cloudflare.config.ts` is now a function of the mode and reads it. An unknown mode stops the build, and so does a staging resource with no ID yet.
- **Fixed before it could happen:** the queue names were written in the code, so staging would have retried every import and event message without handling it. The Worker now reads its queue names from its own config.
- **No default environment in the scripts.** `check:oracle`, `evals`, `db:migrate:all`, `tenant:register`, `hyperdrive:create` and `auth:migrate` need `--env`. Plain `npm run deploy` stops and asks where, because `cf` would take it as production.
- **Dry runs, nothing deployed:** the production build has the right names and IDs. The staging build was tried with stand-in IDs, and held none of production's names or IDs.

- **Staging's own resources, created 2026-12-28 in the second account:** D1 `learn-mcp-step-18-staging-auth` (`d7533d77-24af-47d1-9e58-7a4241ecbd35`) with the sign-in migration applied, KV `learn-mcp-step-18-staging-config` (`c84c18bc9359440fa5bb741c57ebde38`), and queues `learn-mcp-step-18-staging-order-imports` and `learn-mcp-step-18-staging-order-imports-dlq`. I created its two Neon projects, `stockroom-staging` and `stockroom-staging-northwind`. Claude checked, printing yes or no only, that they are separate, empty and used by no other environment, then applied all 15 migrations to both: row-level security is forced on all 23 tables with a company column, and the connector role can't bypass it. Its two Hyperdrive configs, caching off, are `learn-mcp-step-18-staging-db` (`44466c5f2ca74c0096d08129a1513e91`) and `learn-mcp-step-18-staging-tenant-northwind` (`15c7281fb3bd4e15a93928713255476f`). I sent Claude the two connector-password commands one at a time and it ran them; then I told it to run the two Hyperdrive commands and the secrets command. None of them printed a password or key.

- **First staging deploy, 2026-12-28,** from commit `ee54e9d`: version `0325a0a7-3ee6-4141-be49-eb1276acd88b` at https://learn-mcp-step-18-staging.techbitz-ai-solutions-2.workers.dev/mcp. Checked without signing in: `/mcp` answers 401 with no token and with a fake one, five closed organization endpoints answer 404, and the sign-in page loads.

- **Staging companies set up, 2026-12-29.** I signed up as Northwind in Claude and as Riverside in ChatGPT (their IDs are in `verification/oracle.md`). With my approval, Claude named them, put Northwind on the enterprise tier before it had data, and loaded 140 orders, 3 policy documents (13 passages) and 10 product embeddings for each. Checked afterwards: Northwind's only row in the shared database is its `tenants` row, Riverside has nothing in Northwind's database, and the connector role sees no orders without a company set.
- **"Failed to fetch" on Create account, seen once on staging and once on production (2026-12-29, about 14:22 UTC).** The request never reached the Worker: production's logs show the sign-in page opening at 14:12:19 and no sign-up after it, and no account was created. On staging, only the two sign-ups that worked were logged, so the failed press created nothing there either. Not a redirect inside the fetch: the server answers with JSON and the page then changes address itself. So the connection failed between the browser and Cloudflare; why isn't known. Pressing the button again is safe. The sign-in link lasts 10 minutes, so after that, connect again from the app.

- **Live check on staging, 2026-12-29.** Claude (Northwind Retail) and ChatGPT (Riverside Supplies) each named the right company and gave 140 orders and PKR 2,415,160. On the discount allowed without approval, Claude said 5% and ChatGPT said 10%, each right for its own company (`claude-staging-q1.png`, `claude-staging-q2.png`, `chatgpt-staging-q1.png`, `chatgpt-staging-q2.png`).
- **Known limit, same as step 17:** Claude said the rules it got don't say who approves 5% to 10%. The rule is loaded (discounts, line 5), but search returns the three closest rules and it wasn't one of them for that question. Asked "Who has to approve an 8% discount?", staging's search returns it first (similarity 0.698).

- **First production deploy, 2026-12-29,** from commit `7ea444f`: version `dee30087-5a00-47b1-b534-b8677909e9ad`. **Live `/mcp` URL: https://learn-mcp-step-18.techbitz-ai-solutions-2.workers.dev/mcp**. Its secrets are new, not staging's. The same checks without signing in passed, and steps 14 to 17 and staging still answer. I deployed while CI for `7ea444f` was still running: it only added notes and screenshots to `81053fa`, which had passed. CI for `7ea444f` then passed too.

- **Production companies set up, 2026-12-29.** Signed up again as Northwind in Claude and Riverside in ChatGPT (IDs in `verification/oracle.md`), and I checked which email owned which company first. With my approval, Claude did the same setup as on staging: names, Northwind on the enterprise tier, and 140 orders, 3 policy documents and 10 product embeddings each. Production shares its databases with my earlier steps, so every other company's rows were fingerprinted before and after, in all 23 company tables of both databases (9,937 and 9,260 rows): nothing changed. The separation check passed as on staging.

- **Live check on production, 2026-12-29.** Claude (Northwind Retail) said 5% and ChatGPT (Riverside Supplies) said 10%, and both gave 140 orders and PKR 2,415,160.
- **ChatGPT's chart showed one month** (Dec 2025, "Showing the first 1 groups"), with the right totals. That is what `get_sales_summary` returns when it is called with `limit: 1`: the totals cover the whole period and the bars stop at the limit, oldest month first. Repeating that call gave the same result, and without a limit it gave all 12 months. The audit log doesn't keep arguments, so the limit ChatGPT sent is inferred. The wording "1 groups" is a small display flaw.

- **CI/CD built, 2026-12-29 (instruction 4), not run on GitHub yet.** After the tests, `main` builds staging and production from one commit, deploys staging, checks it live and waits for my approval before production. Commits that change only notes or screenshots deploy nothing. The decisions are in `scripts/release-lib.ts`, tested in `test/release.test.ts`. Full local run: all 915 tests pass (51 files).
- **What stops a bad release:** the build check refuses a build with the other environment's names or IDs, or a secret's value; production goes out only if its commit is the newest one on staging; and the live check runs after each deploy. Tried by hand: both real builds pass, production's build offered as staging's is refused, and both live servers pass.
- **Staging CI token replaced, 2026-12-30 entry.** The first token was shown in a screenshot by accident before the pipeline ever ran. I rolled it in Cloudflare, which gives it a new value, and updated the GitHub secret (GitHub shows it changed 2026-12-29 19:21 UTC). The token was meant for the staging Worker only, so production was not in its scope.
- **First pipeline run, 2026-12-30: staging refused, nothing deployed.** Tests, architecture check and both builds passed. The staging deploy then stopped with a 403 while listing the queues, because the token covers one Worker and no queues. Production was skipped, so my approval gate is still unproven. In the code of `cf` 1.1.0, every `cf deploy` also rewrites the queue consumers and the Workflow, which would need write access to every queue in the account.
- **So CI releases code only, and its tokens only read queues** (plan.md, decision 7). `scripts/release-version.ts` checks that the queue and Workflow settings match the live ones, uploads the build as a new version and makes it live. Changed settings, and changes to the report job, go out by hand with `npm run deploy:<environment>`.
- **Tried here on 2026-12-30, nothing deployed.** Dry runs pass for both environments with my own sign-in; the wrong build and a changed queue setting are refused. Tests: 918 of 919 passed in the full run. The end-to-end import test ran past its 60-second limit while two halves ran at once; alone it passed, in 49 seconds. That is close to the limit, so it may fail again.
- **Evals stay by hand** (plan.md, decision 4), so CI doesn't block on their pass rate as instruction 4 asks. My approval does.

### Still to do by hand

- Done 2026-12-30: both GitHub environments and their Cloudflare tokens (Editor on one Worker each, 90 days). Only `main` can deploy, and production waits for my approval. Renew both tokens before they expire.
- Add **Queues Read** to both Cloudflare tokens.
- Push the pipeline, look at staging, and **reject** production once, to prove the gate holds.

### Tests

- After the copy: `npm run typecheck` and the architecture check (18 rules) pass, and all 896 tests pass (49 files) in one local run.
- After the environments (instruction 3): the typecheck and the architecture check pass. The full local run passed 903 of 904 tests (50 files). The one failure was a race in an old test (`test/events.test.ts`, S7): it shared a company with earlier tests, and one of their real queued events arrived while it was counting webhook calls. It now has its own company, and that file passes. The full suite then passed in CI for commit `943ebfb` ([run 52296452531](https://github.com/samreensami/inventory-ai-mcp-app/actions/runs/52296452531)).
