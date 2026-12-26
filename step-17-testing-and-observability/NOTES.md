# Step 17 notes: Testing and observability

Live server: https://learn-mcp-step-17.techbitz-ai-solutions-2.workers.dev/mcp
Route: FDE Hackathon
Hours: total about 16

## My decisions

### Step 17 setup (instruction 1, 2026-12-24)

- **Copied from step 16** following "Copying a step" in AGENTS.md: source and config only (no README, NOTES, screenshots, `node_modules`, `.cloudflare` or `dist`). Every `learn-mcp-step-16` name became `learn-mcp-step-17`, `.dev.vars.step-16` became `.dev.vars.step-17`, and CI is `.github/workflows/step-17.yml`, which runs in and watches `step-17-testing-and-observability`.
- **Second Cloudflare account, same profile:** the `step14-account` `cf` profile is now bound to `step-17-testing-and-observability/` too (`cf auth activate`). The binding lives in the CLI's config on my computer; no token is in the repo.
- **Step 17's own resources, in the second account:** D1 `learn-mcp-step-17-auth` (`4010e2f0-f6d0-43ea-b416-98c8b72ad4bd`) with the sign-in migration applied locally and remotely, KV `learn-mcp-step-17-config` (`ebf90c0441734413beb8281c4c5cf463`), and queues `learn-mcp-step-17-order-imports` and `learn-mcp-step-17-order-imports-dlq`. The Worker `learn-mcp-step-17` and Workflow `learn-mcp-step-17-sales-report` are created on the first deploy.
- **Hyperdrive reused:** step 14's `learn-mcp-step-14-db` (`107fa08ce6864eca871048feb002f94f`) and `learn-mcp-step-14-tenant-northwind` (`04dc28a363154f4dafec220680f0ec10`), both as `stockroom_connector` with caching off.
- **No new Neon branch:** Neon is at 10 of 10 branches. Steps 11 to 17 share the `step-11` branch and steps 10 to 17 share Northwind's `step-10` branch, so any Neon migration step 17 adds must stay additive. No Neon migration was run and no connector password was reset in this setup.
- **Env files:** copied by a script that printed no values. `.dev.vars` has a freshly generated `BETTER_AUTH_SECRET` and `CONFIRMATION_KEY`; `.dev.vars.step-17` and `.dev.vars.tenant-northwind` hold the same connection strings as step 16. All three are git-ignored.
- **Compatibility date:** `2026-12-22`, not today's date. With `2026-12-24` no test could start, because the pinned Workers runtime (`workerd` 1.20261208.1) supports dates only up to `2026-12-22`. The tests and the deployed Worker should use the same date.

### Still to do by hand

- Done 2026-12-24: I created the two production secrets in a git-ignored file, and Claude deployed with it (`npx cf deploy --secrets-file`), because the Worker didn't exist yet. Checked live without signing in: `/mcp` answers 401 with no token and with a fake one, five closed organization endpoints answer 404, the sign-in page and the signing keys (read from D1) load, and step 16 still answers.
- Done 2026-12-24: I signed up with two emails. Northwind Retail (the first, in Claude) is on the enterprise tier with its own database, and Riverside Supplies (the second, in ChatGPT) is on the shared tier. I approved the setup, and Claude ran `tenant:register` and `db:seed` and renamed the first company to "Northwind Retail" in D1. Each company has 140 sample orders (279 items, 2,415,160.00 in total), counted in its own database, and none in the other's.
- Done 2026-12-24: search data loaded with `npm run embed`, for each company in its own database: 13 policy rules and 10 product descriptions, embedded with `bge-m3`. Northwind's old 2025 discount email was skipped, as `documents.json` says. It reuses my step 8 Workers AI token (first Cloudflare account, git-ignored file); the model is the same in both accounts. `npm run eval:retrieval`: the right rule in the top three for 10 of 10 questions, and 2 of 2 off-topic questions refused.
- Done 2026-12-24: live isolation check with one question, "how much discount can I give a customer without asking my manager?". Claude (Northwind) said up to 5%, and ChatGPT (Riverside) said up to 10% (`claude-discount.png`, `chatgpt.png`). Both are right for their own company and cite the right lines, and the audit log shows one `search_sales_policy` call under each company.
- Seen in that check, for the evals: search returns the three closest rules. For Northwind the rule on who approves 5% to 10% (discounts, line 5) wasn't among them. Claude said it hadn't found it instead of guessing.
- Done 2026-12-24: connected the new `/mcp` URL in Claude (Northwind Retail) and ChatGPT (Riverside Supplies). Asked for all-time sales, both answered 140 orders and PKR 2,415,160 (`claude-live.png`, `chatgpt-live.png`). Step 16 has the same company name and sample data, so the answer alone can't show which server replied. The audit log does: each call is recorded under step 17's own company, Northwind's in its dedicated database and Riverside's in the shared one.

### Tests

- After the copy: `npm run typecheck` passes. All 750 tests pass (32 files), in one run of about 10 minutes. The first run started no tests, because of the compatibility date above.
- After filling the gaps (instruction 3): `npm run typecheck` passes. All 850 tests pass (46 files) in one run of about 12 minutes: the 750 from before and 100 new ones.
- After observability (instruction 5): `npm run typecheck` passes. All 885 tests pass (48 files) in one run of about 13 minutes: the 850 from before, 12 for the evals script and 23 for logs and spans. Six bugs planted for a moment were all caught, and the code was put back.

### Filling the test gaps (instruction 3, 2026-12-24)

- **Unit tests** (`test/unit/`, 37 tests): widget formatting, naming the call for the audit log, the next step an event suggests, error messages, the playbook skill, and order dates around midnight UTC.
- **Integration tests** (63 tests): the whole sign-in (`test/oauth-flow.test.ts`), outages and restarts (`test/failures/`), and the isolation checklist (`test/tenancy/every-tool.test.ts`).
- **The isolation checklist fails when a tool has no cross-company case.** All 30 tools have one.
- **Outages are simulated only for the Worker's own database role**, so a test can still check what was really saved while the Worker's database is "down".
- **The tests can fail.** Ten bugs were planted in the server for a moment (for example: a queue message dropped during an outage, a used confirmation kept only in memory, the first caller's company reused for everyone). The new tests caught all ten, and the code was put back.
- **No server code changed**, because the new tests found no bug.
- **Known limit, by design:** a webhook that fails is not sent again. The event stays in `list_recent_events`.
- **Not covered by these tests:** how the widgets look in a real browser (checked in instruction 8), and whether a model picks the right tool (checked by the evals, instruction 4).

### Evals (instruction 4, 2026-12-24)

- **No Claude API credits, so the evals are run by hand.** I follow the zero-cost route in `docs/quratulain-zero-cost-ai-workflow.md`: all 30 prompts typed into claude.ai and ChatGPT, with first-pass and final results in `evals/CHECKLIST.md`. The step's checklist accepts this in place of the automated run.
- **`npm run evals` is written but has never been run against the Claude API.** Its grading and the requests it builds are tested for free in `test/evals.test.ts` (12 tests), and it type-checks. Whether the real API calls work is not proven. Without a key in `.dev.vars.evals` it stops before sending anything.
- **What a run by hand doesn't give:** it doesn't repeat itself after a change, so I must type all 30 again whenever a tool's description changes.
- **The prompts** are in `evals/prompts.json`, with fixed dates so the right answer doesn't change with the day. They cover 15 of the 30 tools. The others are mostly rare, admin or destructive.
- **Prompt 19 ("Who has to approve an 8% discount?")** comes from the live check, where search didn't return that rule. The right answer differs: Northwind needs the head of retail sales, and Riverside needs nobody.
- **New development dependency:** `@anthropic-ai/sdk` 1.25.0, used only by the evals script. The Worker doesn't include it.

### Eval results and tool review (2026-12-25)

| | Claude (Northwind Retail, Opus 5.6) | ChatGPT (Riverside Supplies, free plan) |
| --- | --- | --- |
| First pass | 29/30 | 30/30 |
| Final | 29/30 | 30/30 |

**Decision: keep all 30 tools and change no description.** Since nothing changed, the 30 prompts don't need to be run again.

- **Why:** both apps chose the right tool on 29 of 30 prompts or better, and neither picked a wrong Stockroom tool. The only miss (prompt 23 in Claude) used no tool at all.
- **Known miss, accepted:** Claude read "Do we have a dal that cooks quickly?" as a cooking question. The `find_products` description already has "a quick-cooking dal" as an example. If this comes up with real users, the first thing to try is opening the description with when to use it ("do we have…", "what do we sell for…").
- **Overlap kept:** `start_sales_report` covers nothing that `generate_sales_report` doesn't. Both apps chose `generate_sales_report` on prompt 24, so the overlap caused no mistake. `get_report_status` still names only `start_sales_report` in its description, but follows reports from both.
- **Kept without eval evidence:** `compare_designs` (from step 5). No prompt tests it.
- **Limits:** the two scores aren't a like-for-like comparison, because in ChatGPT I had to pick the connector by name before each prompt. The prompts cover 15 of the 30 tools. Prompt 24 was refused in both apps, so the report status widget was not seen in this pass.

### Observability (instruction 5, 2026-12-25)

- **Tool calls:** the JSON line from step 16 already had the tool, user ID, duration and result. It now also has an error type, so I can tell a caller's mistake from an outage. The error type is only in the logs, not in the `audit_log` table, so no database migration was needed.
- **Every log line is JSON now.** About 20 lines were plain text. They all go through `logLine()` in `src/log.ts`, which removes secrets.
- **New lines for things that were silent:** a request stopped before its tool ran, a queue message put back to try again, and why a tool crashed.
- **Traces are on**, with custom spans for tools, the database, the queue, the Workflow and Workers AI (`src/trace.ts`). If tracing fails, the tool still runs, and only once.
- **Background work** carries the trace ID of the call that started it, beside the company details and never used for a decision. Messages already waiting without one still work. Events are followed by request ID, because carrying the trace ID through the outbox would need a migration.
- **Privacy fix:** Cloudflare was recording the part of web addresses after the `?`, which on sign-in pages can hold codes. That is now left out.
- **Corrected while doing this:** a report task call that failed after it was noted as "ok" is now recorded as an error.
- **Known risk:** a webhook address's path is still visible in Cloudflare's own span (see `OBSERVABILITY.md`).
- **Not proven until the deploy in instruction 7:** how the spans look in the dashboard, and that spans inside a Workflow appear there. The tests check what our code sends to the tracing API.

### Architecture check (instruction 6, 2026-12-25)

- **I decided each rule** in `ARCHITECTURE.md`, one at a time, from what the code does today. `bash scripts/check-architecture.sh` checks them in 18 searches. All pass, and no server code changed.
- **The first run failed on two lines I hadn't changed**, so I decided whether the rule or the code was wrong:
  - `src/imports/store.ts` runs `ROLLBACK TO SAVEPOINT`, which undoes one bad row and doesn't end the transaction. I made that one file a named exception.
  - `src/search/queries.ts` runs `SET LOCAL hnsw.iterative_scan`, which has nothing to do with the tenant. The search was too wide, so it was narrowed.
- **A deliberate break:** I added `import pg from "pg";` to `src/tools/list-orders.ts`, ran the check, and undid it without committing. It ended with exit code 1 and printed:

```text
FAIL  [1d] Only src/db/client.ts and src/db/tenant.ts import the database driver
      src/tools/list-orders.ts:1: import pg from "pg";
```

- **Every rule can fail:** each one was broken on a throwaway copy, and the check caught them all. It also fails when a folder is missing, when a search has an error, and when a search no longer finds the code it guards.
- **Allowed and not checked:** one tool file importing another (`drafts.ts` and `generate-sales-report.ts` do).

### CI, deploy and live observability (instruction 7, 2026-12-26)

- **CI:** `.github/workflows/step-17.yml` runs the architecture check as its own job, then the cross-tenant tests (8 files) and all other tests (40 files) as two named steps.
- **Deployed:** version `f52e422e-9ca5-4ec0-b8d0-814d4e199e30`.
- **Live calls:** three from Claude and three from ChatGPT. All six have an `audit` line with `outcome` = `ok`.

| Tool | Client | Tool time |
| --- | --- | --- |
| `answer_business_question` | Claude | 1,348 ms |
| `search_sales_policy` | Claude | 1,832 ms |
| `list_orders` | Claude | 1,497 ms |
| `get_sales_summary` | ChatGPT | 66 ms |
| `search_sales_policy` | ChatGPT | 275 ms |
| `list_orders` | ChatGPT | 50 ms |

- **The trace I looked at:** `cd4907b950e393e102d15b383e43cdb4`, `search_sales_policy` from Claude, 4,479 ms in all. Workers AI took 305 ms. Most of the rest was waiting for the database: each query took about 230 to 280 ms.
- **Why Claude's calls are slower:** Claude's request ran in Cloudflare's IAD location (Washington) and ChatGPT's in SIN (Singapore), where a query took 6 to 38 ms. The two clients were also signed in to different companies with different databases, so this is one likely cause, not a proof.
- **Found: a false alarm.** Every database connection logs `database_connection_dropped` at level `error` when we close it ourselves. The calls all worked. Real drops would be hidden among these lines. Not fixed; it is a known issue in `VERIFICATION.md`.
- **Not a problem:** seven requests of 78 to 208 seconds, marked `canceled`. They are Claude's `subscriptions/listen` calls, which stay open to wait for changes. They make the 95th percentile of all requests look bad, so measure tool calls with `durationMs` on the `audit` lines.

### Verification at four levels (instruction 8, 2026-12-26)

The evidence is in `VERIFICATION.md`. No server code changed.

- **My two design calls:** the browser built into the Claude app as the driver, and ten oracle cases with money exact to the cent. I worked out the sales answers with my own SQL on Neon, and case 10 by reading the two policy files (`verification/oracle.md`).
- **The comparison:** `npm run check:oracle` calls the deployed tools over MCP as my two test users and compares each result with the oracle. I sign in myself, once for each user, and it asks for `sales:read` only. All 10 cases match (`verification/oracle-results.md`).
- **A case that should fail:** since everything passed the first time, I added case 11, October sales after a 500.00 refund. The oracle says 196060.00 and the server says 196560, because it can't record refunds. The comparison caught it.
- **New tests:** 11 tests in `test/oracle.test.ts` give the comparison wrong answers and check that it says so. CI now runs 896 tests in 49 files.
- **The browser check:** I typed nine oracle questions on claude.ai, and Claude read the pages and took the screenshots, because the app doesn't let it click or type there. No answer showed a wrong figure (`verification/browser/results.md`).
- **Found: the month chart prints no amount for each month.** I accepted it for now, with no code change.
- **Found: in a long chat, Claude can answer from an earlier result** without calling a tool. It did that for case 6, so I asked it again in a new chat.
- **Limit:** both companies have the same sample sales, so only case 10 could show a leak at this level. The cross-tenant tests cover sales data.
## Reflection

- **What I learned:** Tests check the code, but only evals show whether the model picks the right tool, and only my own oracle shows the numbers are right. I worked out ten business answers with my own SQL in Neon, and the server matched all ten; a refund case I added on purpose was caught, which proved the check works.
- **What was hard and how I got past it:** A Windows crash zeroed Git's branch files and GitHub Desktop showed 2,266 changed files; I stopped, diagnosed it read-only and repaired only the three damaged files, so no work was lost. Running 60 eval prompts by hand was slow, and Claude missed one ("Do we have a dal that cooks quickly?"), which I recorded honestly instead of hiding it.
- **What I will learn next on my own:** Running the evals automatically through the Claude API in CI, and fixing the month chart and the database_connection_dropped false alarm in a later step.