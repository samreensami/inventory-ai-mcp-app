# Production plan: Stockroom sales server (step 18)

**Status:** waiting for my approval. Nothing in this plan has been built yet.
**Date:** 2026-12-27

## The goal

Every change goes to **staging** first, is proved there, and reaches **production** only after I approve it. A mistake in staging can't touch production's data, and a bad release can be undone in minutes.

## Decisions for me

| # | Question | Recommended | Other choice |
| --- | --- | --- | --- |
| 1 | Where does staging's business data live? | **Two new free Neon projects:** `stockroom-staging` and `stockroom-staging-northwind`. Neon's limit is 10 branches *per project*, and the free plan allows 100 projects, so no branch is added to the full project | Delete a graded step's branch and reuse its place. That can't be undone, and Northwind's staging data still needs a home |
| 2 | Where does production's business data live? | **Where it is now:** the `step-11` branch and Northwind's `step-10` branch, through the two step 14 Hyperdrive configs. No new password or config | Two more new Neon projects. Cleaner, because production would no longer share a database with steps 11 to 17, but more to set up |
| 3 | Custom domain? | **Not now.** Neither of my Cloudflare accounts has a domain, and buying one costs money. The config gets a place for it, and production stays on `workers.dev` | I buy a domain and add it to the second account **before** the first production deploy |
| 4 | Automated evals before production? | **By hand for now,** because I have no Claude API credits. The release waits for my approval, and I approve only with the results in `evals/CHECKLIST.md` | Buy API credits. The eval script also needs an access token that comes from signing in and soon expires, so CI couldn't run it unattended without more work |

**A limit of decision 2:** production shares its tables with the live steps 11 to 17. Row-level security keeps the companies apart, but this is acceptable only because it is sample data. For a real client, production needs its own database. Until then, any production migration must only add things.

## The three environments

| | dev | staging | production |
| --- | --- | --- | --- |
| Runs | on my computer (`npm run dev`) | second Cloudflare account | second Cloudflare account |
| Mode | `development` | `staging` | `production` |
| Worker | none deployed | `learn-mcp-step-18-staging` | `learn-mcp-step-18` |
| Address | `http://localhost:8787` | `https://learn-mcp-step-18-staging.techbitz-ai-solutions-2.workers.dev` | `https://learn-mcp-step-18.techbitz-ai-solutions-2.workers.dev` |
| D1 (sign-in) | local copy | **new** `learn-mcp-step-18-staging-auth` | `learn-mcp-step-18-auth` (exists) |
| KV (settings cache) | local copy | **new** `learn-mcp-step-18-staging-config` | `learn-mcp-step-18-config` (exists) |
| Queue and dead-letter queue | local copy | **new** `learn-mcp-step-18-staging-order-imports` and `…-dlq` | `learn-mcp-step-18-order-imports` and `…-dlq` (exist) |
| Durable Object `UserState` | local copy | its own, created with the Worker | its own, created with the Worker |
| Workflow | local copy | `learn-mcp-step-18-staging-sales-report` | `learn-mcp-step-18-sales-report` |
| Neon, shared companies | my dev branch | **new** project `stockroom-staging` | `step-11` branch |
| Neon, Northwind | Northwind's dev branch | **new** project `stockroom-staging-northwind` | Northwind's `step-10` branch |
| Hyperdrive (caching off) | not used | **new** `learn-mcp-step-18-staging-db` and `learn-mcp-step-18-staging-tenant-northwind` | step 14's two configs (exist) |
| Secrets | `.dev.vars` | its own two | its own two |

I checked that my dev databases are different from production's. Workers AI is shared by all three: it runs a model and stores none of our data.

**Free-plan room, second account:** D1 goes from 5 to 6 of 10, and Hyperdrive from 2 to 4 of 10. Workers are far below the limit of 100.

## What changes in the code

1. **`cloudflare.config.ts` becomes a function of the mode.** One small table holds each environment's names and IDs, and everything else is written once, so staging and production can't drift apart. An unknown mode stops with an error instead of falling back to production.
2. **Queue names must stop being fixed in the code.** `src/index.ts` compares each incoming batch with the production queue names in `src/imports/message.ts`. In staging no name would match, so imports and events would not be processed. The Worker will read its queue names from its own config, with a test that covers staging.
3. **The scripts take an environment.** `check-oracle.ts`, `evals.ts`, `create-hyperdrive.ts`, `migrate-all.ts`, `seed-my-company.ts` and `tenant-register.ts` name one environment today. Each will need to be told `staging` or `production`, so I can't change the wrong one by leaving a word out.
4. **New npm scripts:** `deploy:staging` and `deploy:production`. Plain `npm run deploy` will stop and ask which one, because `cf` uses `production` when no mode is given.
5. **A test for the config:** staging and production must share no D1, KV, queue, Workflow, Hyperdrive or address.

No tool, permission or tenant rule changes.

## Custom domain

When there is a domain, it goes under `domains` in the production part of the config, and `cf deploy` attaches it. `BETTER_AUTH_URL` must change in the same release. That address is part of every access token, so **everyone has to connect again**. It is better done before customers connect, not after.

## Secrets

| Secret | Where it lives | Who sets it |
| --- | --- | --- |
| `BETTER_AUTH_SECRET`, `CONFIRMATION_KEY` | Worker secrets, different in staging and production | Me, from a git-ignored file that shows no values |
| Neon passwords | inside Hyperdrive, and in git-ignored files for the migration scripts | Me, in my own terminal |
| Cloudflare token for CI | GitHub environment secrets, never in the repo | Me, in the Cloudflare and GitHub pages |

- My fork is public, so only names and IDs may be committed.
- **A risk to know:** a CI token that can deploy step 18 may be able to change the other Workers in the same account, including steps 14 to 17. I will give it only the permissions the deploy needs and an expiry date.

## CI/CD (instruction 4)

1. **Every push:** architecture check, typecheck, cross-tenant tests and all other tests.
2. **On `main`, if they pass:** build and deploy staging.
3. **Then it waits for me.** The GitHub environment `production` has me as required reviewer, which is free for public repos.
4. **After I approve:** deploy production.

**"Build once" means once per environment.** `cf` records the mode in the build and refuses to deploy a staging build as production. So CI builds both from the same commit with the same lockfile, keeps them, and deploys each with `cf deploy --prebuilt`. The code is the same; only the names and IDs differ.

Migrations are not run by CI. I approve each one, and it runs on staging first.

## Before each production release

All on staging, for the exact commit being released:

- [ ] CI is green, including the cross-tenant suite
- [ ] A live isolation check: each test company sees only its own data
- [ ] `npm run check:oracle` matches, and the browser check is done
- [ ] The evals, by hand, if a tool or its description changed
- [ ] `VERIFICATION.md` names this commit
- [ ] No blocking finding from `REVIEW.md` (written in instruction 6)

The cross-tenant suite runs against a throwaway database in CI, not against staging itself. The live check covers the deployed staging server. `VERIFICATION.md` will say this.

## Releases and rollback

- **First production deploy:** goes to 100%, because there is no earlier version to share traffic with.
- **Later releases:** upload the version, give it 10% of traffic, watch the logs, then 50%, then 100%.
- **Rollback:** send 100% of traffic back to the last good version. I will practise it once in staging.
- **A rollback changes code only.** It doesn't undo a database change, so migrations must work with the old version too. It also can't cross a change to the Durable Object classes, so that kind of change gets a release of its own.

## Order of work

1. I approve this plan.
2. **Instruction 3:** change the config, code and scripts, and pass all tests. Nothing is deployed.
3. Claude creates staging's D1, KV and queues. I create the two Neon projects and run the password and Hyperdrive commands.
4. Create staging's tables from the migration files, then deploy staging. I sign up with two test users, and we load the sample data.
5. Check staging, then deploy production the same way.
6. **Instructions 4 to 6:** CI/CD, the cross-client test plan, the release checklist, the review and the practice rollback.

## What I do by hand

- Create the two Neon projects, in the same region as now (Singapore), and paste their connection strings into git-ignored files.
- Run the commands that hold a password: the connector passwords, the Hyperdrive configs and the Worker secrets.
- Create the Cloudflare token, and the GitHub environments with me as reviewer.
- Sign up the test users in each environment, and connect Claude and ChatGPT.
- Commit, push and approve every production release.

## What this plan does not do

- It adds no monitoring alerts. I look at the logs myself after each release.
- It adds no backups beyond what Neon's free plan includes.
- It is not ready for real customer data until decision 2 is changed.

## Sources

[cf modes and prebuilt deploys](https://developers.cloudflare.com/cf/projects/#modes) · [Hyperdrive limits](https://developers.cloudflare.com/hyperdrive/platform/limits/) · [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) · [Neon plans](https://neon.com/docs/introduction/plans) · [Rollbacks](https://developers.cloudflare.com/workers/versions-and-deployments/rollbacks/) · [Gradual deployments with Durable Objects](https://developers.cloudflare.com/workers/versions-and-deployments/gradual-deployments/with-durable-objects/) · [GitHub environments](https://docs.github.com/en/actions/reference/workflows-and-actions/deployments-and-environments)
