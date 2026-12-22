# Step 15 notes: Events

Live server: https://learn-mcp-step-15.techbitz-ai-solutions-2.workers.dev/mcp
Route: FDE Hackathon

## Test results in Claude and ChatGPT (2026-12-22)

- **Claude (Northwind Retail)** and **ChatGPT (Riverside Supplies)** each subscribed to both events with no webhook, set a monthly target of 1,000 and created two orders (700 and 380).
- **Events:** each company got two `order.created` events and one `sales.threshold_reached` (total 1,080, target 1,000).
- **Isolation:** neither company saw the other's events. Both used the same customers and amounts, so the order IDs tell them apart: 1414 and 1415 for Northwind, 1551 and 1552 for Riverside. The outbox in each database shows the same.
- **Not tested live:** webhook delivery. Only the automated tests cover it.

### Client support

- Claude and ChatGPT both read events by calling the `list_recent_events` fallback when asked. Nothing was pushed to either chat.
- This server doesn't implement the native Events protocol (`events/poll`, `events/stream`, `events/subscribe`), so native push was not used. The [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 2026-12-22) lists no Events support for Claude web and Desktop, and webhook support for ChatGPT.

### Known gaps

- No timer re-sends a stuck event: in a quiet company it waits for the next order.
- A failed webhook isn't retried, and its endpoint isn't verified before the first delivery.
- The webhook secret passes through the chat.
- DNS rebinding between the lookup and the `fetch` is caught only at the next check.
- Bulk imports don't send `order.created`.
- Each event makes one call per company member, which would be slow with thousands of members.

### Screenshots

- `claude.png`: Claude, the second order and all three events.
- `claude-subscribe.png`: Claude, subscribing and the first order.
- `claude-events.png`: Claude, the target saved and the first event in `list_recent_events`.
- `claude-isolation.png`: Claude, listing events again, only Northwind's three.
- `chatgpt.png`: ChatGPT, Riverside's three events.
- `chatgpt-subscribe.png`: ChatGPT, the same events and the suggested next steps.
- `chatgpt-events.png`: a Claude (Northwind) screenshot saved under this name, to be replaced.

## My decisions

### Step 15 setup (instruction 1, 2026-12-21)

- **Copied from step 14** following "Copying a step" in AGENTS.md: source and config only (no README, NOTES, screenshots, `node_modules`, `.cloudflare`, `dist` or env files). Every `learn-mcp-step-14` name became `learn-mcp-step-15`, `.dev.vars.step-14` became `.dev.vars.step-15`, and CI is `.github/workflows/step-15.yml`, which watches `step-15-events/**`.
- **Second Cloudflare account, same profile:** the `step14-account` `cf` profile is now bound to `step-15-events/` too (`cf auth activate`). The binding lives in the CLI's config on my computer; no token is in the repo or any env file.
- **Step 15's own resources, in the second account:** Worker `learn-mcp-step-15`, D1 `learn-mcp-step-15-auth` (`3e11217d-6f1f-4b9b-97bd-fea4e0704777`, auth migrations applied locally and remotely), KV `learn-mcp-step-15-config` (`7c63d63dce084cc19e64deee5708683a`), queues `learn-mcp-step-15-order-imports` and `learn-mcp-step-15-order-imports-dlq`, and Workflow `learn-mcp-step-15-sales-report` (created on first deploy).
- **Hyperdrive reused, to save effort and stay under the free limit:** step 14's `learn-mcp-step-14-db` (`107fa08ce6864eca871048feb002f94f`, the shared project's `step-11` branch) and `learn-mcp-step-14-tenant-northwind` (`04dc28a363154f4dafec220680f0ec10`, Northwind's `step-10` branch), both as `stockroom_connector` with caching off. Hyperdrive configs carry no step-specific state, so sharing them is safe.
- **No new Neon branch:** Neon is at 10 of 10 branches. Steps 11 to 15 share the `step-11` branch and steps 10 to 15 share Northwind's `step-10` branch, so any Neon migration step 15 adds must stay additive.
- **Connector passwords:** not reset; `db:connector-password` was not run.
- **Env files:** copied by a script that printed only true/false checks. `.dev.vars` has a freshly generated `BETTER_AUTH_SECRET`; `.dev.vars.step-15` and `.dev.vars.tenant-northwind` are unchanged copies. All three are git-ignored.
- **Sign-in is new:** a fresh D1 means new users and company IDs, so I signed up again with two emails and registered the new companies in the shared `tenants` table: Northwind Retail (enterprise tier) and Riverside Supplies (shared tier), 140 sample orders each.
- **Compatibility date:** `2026-12-21`, today's date in UTC.
- **Done by hand:** I set `BETTER_AUTH_SECRET`, applied migration 0014 and deployed.

### How Events delivery works (instruction 2)

- **Poll:** the client calls `events/poll` with a cursor and gets the events since then, plus how long to wait (`nextPollMs`) before the next poll.
- **Push:** the client keeps an `events/stream` request open and the server sends each event down it as a notification.
- **Webhook:** the client registers an https URL with `events/subscribe`, and the server POSTs each event there (signed, on a renewable lease).
- **Support:** every event has a stable `eventId` for dedup. From the [client matrix](https://modelcontextprotocol.io/extensions/client-matrix) (checked 2026-12-22): Claude web and Desktop have no Events support, Claude Code supports poll and push, and ChatGPT supports webhook. So this server offers tools that work everywhere: `subscribe_to_events`, `unsubscribe_from_events`, and the `list_recent_events` fallback, which works like poll.

### Events design (instructions 3 to 5)

- **Events** (`src/events/types.ts`, documented there):
  - `order.created` carries `{ order_id, total, customer }`.
  - `sales.threshold_reached` carries `{ month, total, threshold }` (`threshold` is the monthly target), and is sent at most once per month and target. A target reached by a bulk import, or by an older step on the same database, is reported by the next `create_order` dated in that month.
  - A webhook gets `{ eventId, name, timestamp, data }`. Payload text is data, not instructions.
- **Monthly target:** a new company setting, `monthly_sales_target` (0 = off), in its own table `company_event_settings`. `sales_threshold` keeps its step 7 meaning (a large single order), which the monthly-sales-review skill and steps 10 to 14 still use.
- **Transactional outbox:** migration `0014_event_outbox.sql` only creates two new tables (`event_outbox` and `company_event_settings`) with their index, policies and grants, RLS forced. It alters nothing that exists, because the branches are shared with steps 10 to 14.
  - `create_order` and `submit_draft` insert the order and its events in one `forTenant` transaction. A rolled-back order writes no event.
  - The month's total is read under the company's order-number lock, and `dedup_key` lets only one order write the event.
- **Publishing:** events are sent after COMMIT to step 15's queue (`learn-mcp-step-15-order-imports`) as messages of kind `event-publish`, holding only the tenant envelope and the event ID.
  - If a send fails, nothing is lost. The row stays unpublished, and the next order in the company re-sends rows older than a minute (the relay). Known gap: there is no timer, so in a quiet company a stuck event waits for the next order.
- **Consumer** (`src/events/consumer.ts`):
  - It reads the event from the company's outbox under RLS, so a forged envelope finds nothing.
  - It lists the company's current members from D1, so removed members are skipped.
  - It offers the event to each member's UserState, then marks the row published.
- **Dedup:**
  - Every event has a unique UUID `event_id`.
  - Each UserState remembers delivered IDs for 7 days and the last threshold sent per month, so a repeated queue message delivers nothing new.
  - The outbox's `dedup_key` prevents a second row for the same order or month.
- **Removed members:** they get no events (the consumer uses current membership), and `remove_member` also clears their subscriptions in that company.
- **Webhooks** (`src/events/webhook.ts`): checked when subscribing and again before each delivery.
  - The URL must use https on port 443, with no user name or password, and a DNS name rather than an IP address.
  - Localhost, single-label names and internal suffixes are refused. Every A and AAAA address (looked up through DNS-over-HTTPS) must be public.
  - Redirects are not followed.
  - Signed with HMAC-SHA256 in the Standard Webhooks format (`webhook-id`, `webhook-timestamp`, `webhook-signature`). Each `subscribe_to_events` call with a webhook makes a new secret, shown once in the result and kept in the user's `UserState`. Events chosen in the same call share it.
  - Known gaps: the secret passes through the chat; a failed webhook isn't retried (`list_recent_events` still has the event); the endpoint isn't verified before the first delivery; DNS rebinding between our lookup and `fetch` is caught only at the next check.
- **Bulk imports** don't send `order.created` (1,000 events per import would bury subscribers).

### Where subscriptions live: per user, not per company

- **Choice:** subscriptions, seen event IDs and last-threshold-sent live in each user's `UserState` object (`org:<orgId>:user:<userId>`).
- **Why:** it reuses step 11's object, with no new Durable Object class or migration. Each person's state is isolated by name and checked by `checkOwner`. A removed member's object is simply never asked.
- **Cost:** a company-wide event must find every subscriber. The consumer lists every member from D1 and calls each member's object, so one event costs one RPC per member, even for members who never subscribed. That's fine for small distributors, but slow for a company with thousands of members.
- **The alternative:** one object per company (`companyObjectName`) would hold every member's subscriptions in one place, making fan-out a single call. But it puts everyone's webhooks in one object, every subscribe for the company competes for that one object, and removing a member means also cleaning that shared list.

### Example flow: an event leads to a task or widget (instruction 5)

1. An admin sets `monthly_sales_target` to 500,000 with `update_company_settings`. A member subscribes with "tell me when we hit our monthly target".
2. An order pushes May 2026 past 500,000, so `create_order` commits the order and a `sales.threshold_reached` outbox row together, and the queue delivers it.
3. In Claude (no Events support), the user asks "any news?" and the model calls `list_recent_events`. It returns `{ month: "2026-05", total: 512300, threshold: 500000 }` with a `suggested_next_step`.
4. The model offers either `generate_sales_report` with `from_month`/`to_month` `2026-05` (a report task with the TaskStatus widget) or `get_sales_summary` from `2026-05-01` (the sales chart widget). For `order.created`, it offers `list_orders` (the orders table widget).

### Tests

- After the copy: `npm run typecheck` passes and `npm test` passes (26 files, 552 tests).
- After instructions 2 to 5: `test/events.test.ts` covers the outbox (written with the order, none on rollback, one threshold event), `list_recent_events` (only this company's events, cursor), no cross-company delivery (including a forged envelope), duplicate delivery ignored (same ID, and the same month's threshold), removed members getting nothing, `remove_member` clearing subscriptions, end to end through the queue, and the webhook URL checks (including no redirect).
- After the pre-commit changes (own monthly target, signed webhooks): typecheck and every affected test file pass. Under heavy load on my computer some files hit their time limits (`cross-tenant`, `imports`, `events`); each passes when run alone. The full suite then passed in one run (27 files, 599 tests).


## Defence video
https://youtu.be/QzlBGsN1Z1c

## Reflection
- **What I learned:** The event is saved in the same database transaction as the order, so an order can never exist without its event. Every event carries the company ID, so only members of that company receive it.
- **What was hard and how I got past it:** GitHub flagged a "Stripe secret" in my test. I checked and it was only the public Standard Webhooks example key, so I built it at runtime and closed the alert. In ChatGPT my first order only opened a form and was not saved, so the threshold event did not come until I pressed Place order.
- **What I will learn next on my own:** Add retries for failed webhooks, and try native push events in Claude Code.
