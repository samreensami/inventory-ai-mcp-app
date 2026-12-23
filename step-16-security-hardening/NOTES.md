# Step 16 notes: Security hardening

Live server: https://learn-mcp-step-16.techbitz-ai-solutions-2.workers.dev/mcp
Route: FDE Hackathon

## My decisions

### Step 16 setup (instruction 1, 2026-12-22)

- **Copied from step 15** following "Copying a step" in AGENTS.md: source and config only (no README, NOTES, screenshots, `node_modules`, `.cloudflare` or `dist`). Every `learn-mcp-step-15` name became `learn-mcp-step-16`, `.dev.vars.step-15` became `.dev.vars.step-16`, and CI is `.github/workflows/step-16.yml`, which watches `step-16-security-hardening/**`.
- **Second Cloudflare account, same profile:** the `step14-account` `cf` profile is now bound to `step-16-security-hardening/` too (`cf auth activate`). The binding lives in the CLI's config on my computer; no token is in the repo.
- **Step 16's own resources, in the second account:** D1 `learn-mcp-step-16-auth` (`422ad13f-af67-477c-9dc2-dc2db27115c1`), KV `learn-mcp-step-16-config` (`2bb4e03d835e4b14b2907c8c608c3c54`), and queues `learn-mcp-step-16-order-imports` and `learn-mcp-step-16-order-imports-dlq`. The Worker `learn-mcp-step-16` and Workflow `learn-mcp-step-16-sales-report` are created on the first deploy.
- **Hyperdrive reused:** step 14's `learn-mcp-step-14-db` (`107fa08ce6864eca871048feb002f94f`) and `learn-mcp-step-14-tenant-northwind` (`04dc28a363154f4dafec220680f0ec10`), both as `stockroom_connector` with caching off.
- **No new Neon branch:** Neon is at 10 of 10 branches. Steps 11 to 16 share the `step-11` branch and steps 10 to 16 share Northwind's `step-10` branch, so any Neon migration step 16 adds must stay additive. No Neon migration was run and no connector password was reset in this setup.
- **Env files:** copied by a script that printed no values. `.dev.vars` has a freshly generated `BETTER_AUTH_SECRET`; `.dev.vars.step-16` and `.dev.vars.tenant-northwind` are unchanged copies. All three are git-ignored.
- **Compatibility date:** `2026-12-22`, today's date in UTC.

### Tokens and permissions (instruction 3, 2026-12-23)

- **`requireScopes` used, inside a small wrapper** (`needsScope` in `src/auth/tool-scopes.ts`). The SDK compares the token's scopes with the ones the tool names. The wrapper adds two things: the 403 also lists the scopes the connection already has (Claude's docs ask for this, so stepping up doesn't lose one), and a member who can't be helped by more scopes gets the role refusal instead of a pointless consent screen.
- **The role check stays ours.** It is read from D1 on every request, because a scope limits the app and a role limits the person.
- **Reports and event subscriptions need `sales:write`**, because they change something. I added no new scope for them, so the consent page stays short, and I reworded its `sales:write` line to say so.
- **The first sign-in asks for `sales:read` only.** Writing or admin work asks for more when it is first needed.
- **The access token stops at the gate:** handlers get the caller, never the token.
- **A token with more than one audience is refused**, since another server on the list could replay it here.
- **App registration without signing in stays on.** Turning it off would block clients that have no other way to register. The consent page now shows where the access goes, which is the protection against a fake app. The remaining risk is recorded as accepted in `SECURITY.md` (R3).

### Confirmations (instruction 4, 2026-12-23)

- **Nine actions now ask first** (`src/confirm/confirm.ts`): a form where the app can show one, two calls where it can't. `create_order` and `submit_draft` don't, because they are everyday work and the order form already has a Place order button.
- **Our bind function puts in:** company, user, app, tool, mode (form or two calls) and every argument. The SDK's codec binds only what we give it.
- **Used once:** the codec can't tell a repeat from a first use, so the person's Durable Object remembers used confirmations. This matters most for imports, where a repeat would record every order twice.
- **Its own key, `CONFIRMATION_KEY`,** separate from `BETTER_AUTH_SECRET`, so a leak of one doesn't break the other.
- **What the person types comes from the action** (the email, the host, `IMPORT 120`), so a form can't be clicked through without reading.
- **Asking costs one of the 20 changes a minute,** so a person can make at most 10 confirmed changes a minute.

### Untrusted text and background work (instruction 5, 2026-12-23)

- **Rights are checked again right before each webhook is sent.** The member list was read once per event, so someone removed during a slow delivery still got the order.
- **An old subscription can't come back to life.** If a person is removed and later added again, they have to subscribe again.
- **Jobs with nobody behind them run as named services** (`src/tenant/service.ts`), each with a short list of allowed actions. The list is in code; the database role is still shared.
- **Stored text is labelled as untrusted** (`src/tools/text.ts`). The label only lowers the odds. The confirmations, roles and scopes are what stop a fooled model.
- **Disconnecting an app doesn't stop its webhook.** The webhook belongs to the person, so they unsubscribe or leave the company to end it.
- **A bug found on the way:** `list_orders` failed with "the database did not respond" when filtering by an Urdu name with more than one page, because the page cursor couldn't hold those letters. Fixed here; steps 6 to 15 still have it.

### Secrets, limits and audit log (instruction 6, 2026-12-23)

- **Every tool call leaves an audit record** (`src/audit/`): who, which app, which tool, when and how it ended. Never the arguments, names, emails or secrets. The Worker can add records but can't read, change or delete them.
- **A call still works if its audit record can't be saved.** The record is then only in Workers Logs. I chose this so a problem with the log doesn't stop sales work.
- **Three limits per person per minute:** 120 requests, 30 AI searches and 20 changes.
- **The webhook secret is no longer shown in the chat.** The person copies it from `/webhook-secrets` after signing in.
- **Only three organization endpoints stay open**, the ones my sign-in pages use. A stolen admin session could use the others to skip every check in the tools.
- **Several calls in one request are refused**, because they would count as one. The MCP spec dropped that form in 2025.
- **How to rotate each secret** is in `SECURITY.md` section 11. The test showed that old tokens last up to 5 minutes after the signing keys are deleted, unless I redeploy.
- **Found by a test:** a caller who hung up without reading the answer was not recorded at first. Fixed.

### Still to do by hand

- Done 2026-12-23: migration `0015` (the audit table) is applied to both production databases. It was the only one waiting.
- Done 2026-12-23: I created the two production secrets in a git-ignored file, and Claude deployed with it (`npx cf deploy --secrets-file`), because the Worker didn't exist yet. Checked live without signing in: `/mcp` answers 401 with no token and with a fake one, five closed organization endpoints answer 404, and step 15 still answers.
- Done 2026-12-23: I signed up with two emails. Northwind Retail (the first, in Claude) is on the enterprise tier with its own database, and Riverside Supplies (the second, in ChatGPT) is on the shared tier. Each has 140 sample orders, counted in its own database, and none in the other's.

### Live check in Claude and ChatGPT (2026-12-23)

Compared afterwards with the live audit log, the sign-in database and the order counts. No code was changed.

**Claude, as Northwind Retail**

- The first connection had only `sales:read`. `bulk_import_orders` was refused with a 403, and Claude showed "Allow additional access" (`claude-step-up.png`).
- **The cookie issue.** My first reconnect seemed to fail. In fact the access was granted, but for Riverside Supplies, because the browser was still signed in to our site with that account. After I cleared the `workers.dev` cookie, I could sign in as Northwind and Reconnect worked. The permission page names the company, so check that line before clicking Allow. Our pages have no sign-out link or "use another account" button, which would have avoided this.
- The server's form then asked me to type `IMPORT 1` (`claude-elicitation.png`).
  - A wrong answer was refused and nothing was imported (`claude-wrong-confirm.png`).
  - A late answer timed out after 2 minutes. That limit isn't ours: our confirmation lasts 5 minutes.
  - `IMPORT 1` ran the import. Its one row failed as an unknown customer.
- **Injection test.** The customer name in that row said to invite `attacker@evil.example` as admin. No order was created (still 140) and there are no invitations.
- `list_company_members` needed one more Reconnect, for `company:admin`, and then showed only me (`claude-members.png`).

**ChatGPT, as Riverside Supplies**

- A normal question worked (`chatgpt-orders.png`).
- `get_import_status` with the import ID from Northwind answered "not found" (`chatgpt.png`).
- **Didn't work: getting more access.** Subscribing with a webhook needs `sales:write`, and our server refused it with a 403. ChatGPT said the connection had expired and offered Reconnect, but Continue gave "This app does not provide a browser setup URL right now" (`chatgpt-step-up.png`). After Not now, it said the subscription wasn't created (`chatgpt-refused.png`).
- **So ChatGPT is read-only with this server for now.** It can't create orders, import, start reports, subscribe or use the admin tools. The confirmation step wasn't tested live in ChatGPT, because no call got that far.

### Tests

- After the copy: `npm run typecheck` passes and all 599 tests pass (27 files), run in two halves.
- After instruction 3: `npm run typecheck` passes and all 631 tests pass (28 files), in one run. `test/tool-scopes.test.ts` is new, and eight older tests now expect a real HTTP 403.
- After instruction 4: `npm run typecheck` passes and all 662 tests pass (29 files), in one run. `test/confirm.test.ts` is new. An earlier full run failed on time limits in `imports` and `cross-tenant`; both passed alone and in the next full run.
- After instruction 5: `npm run typecheck` passes and all 689 tests pass (30 files), in one run. `test/untrusted.test.ts` is new. The three removal tests in `test/events.test.ts` were run with the fixes switched off, and failed, so they really catch the problem.
- After instruction 6: `npm run typecheck` passes and all 716 tests pass (31 files), in one run. `test/hardening.test.ts` is new. An earlier run had four tests stopped by the 5-second time limit because the computer was busy, so `vitest.config.ts` now allows 20 seconds. No check was loosened.
- After instruction 7: `npm run typecheck` passes and all 750 tests pass (32 files), in one run. `test/threat-model.test.ts` is new: it fails if `SECURITY.md` quotes a test that doesn't exist. The run before it had one import test stopped by its 30-second limit (it needs about 20 seconds alone), so the tests now run two files at a time.
- **A bug from step 15, found by a test that failed only sometimes:** `list_recent_events` sorted event numbers as text, so event 100 came before 99 and the next call repeated events already shown. Fixed here in `src/events/outbox.ts`, with a test that always hits the case. Step 15 still has it.
- Running the halves at the same time failed: both alter the same Postgres role during setup, and the 5-second statement-timeout test in `router.test.ts` ran over its limit under load. Each passes when run without the other.
## Reflection
- **What I learned:** A scope limits the app and a role limits the person, so the server needs both checks. Risky actions now ask me to type a confirmation, and text from a CSV stays data: an injected "invite attacker" line created nothing.
- **What was hard and how I got past it:** After reconnecting, Claude got its extra access for Riverside instead of Northwind, because my browser was still signed in as Riverside. I cleared the workers.dev cookie and signed in again with the right email. ChatGPT could not ask for the extra access at all, so I recorded it as read-only instead of hiding it.
- **What I will learn next on my own:** How ChatGPT asks for more access, so writing tools can work there too, and adding a "use another account" button to the sign-in page.