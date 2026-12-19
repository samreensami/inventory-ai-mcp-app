**Live MCP URL:** https://learn-mcp-step-11.techbitz-ai-solutions.workers.dev/mcp

# Step 11 notes: Durable Objects

Route: Semester edition / On my own / FDE Hackathon   (keep one)
Hours: in class ___ · at home ___ · total ___

## What I built and how to run it

- **UserState Durable Object** (`src/state/user-state.ts`), SQLite storage (`exports.durableObject({ storage: "sqlite" })` in `cloudflare.config.ts`), namespace `learn-mcp-step-11_UserState`. One object per person per company, named `org:<orgId>:user:<userId>` by `tenantObjectName()` from the verified token. Only `userStateFor()` in `src/state/client.ts` builds that name; the boundaries test stops tools from naming objects themselves. Each object also records its owner on the first call and refuses any other company or user.
- **Draft tools:** `add_to_draft` (merges repeated products), `view_draft`, `clear_draft` (destructive) and `submit_draft` (idempotent: a repeat returns the same order; two simultaneous submits save one). `submit_draft` saves through the same `createOrder()` as `create_order` and clears the draft only after the order is saved. If the database connection drops mid-save, the draft is marked uncertain and the model is told to check `list_orders` first.
- **Rate limit:** at most 20 write-tool calls per user per rolling minute, checked at the start of all 9 write tools. Over the limit: "Rate limit reached: at most 20 changes per user per minute. Nothing was changed. Try this same call again in N seconds." Reads are not limited.
- **Alarm:** every draft change sets an alarm 24 hours out. When it fires, it clears a draft untouched for 24 hours and forgets old rate-limit entries and old submissions.
- `/mcp` is still stateless (`createMcpHandler` builds a fresh server per request); only UserState keeps state.
- **Run:** `npm run dev`, `npm run typecheck`, `npm test` (473 tests, including `test/user-state.test.ts`), `npm run deploy`.

## Tests in Claude and ChatGPT

| | Claude (Northwind Retail, enterprise tier) | ChatGPT (Riverside Supplies, shared tier) |
| --- | --- | --- |
| Draft over several messages | Built over several messages; a wrong product name was rejected | Built over several messages |
| Submit | SO-1141 | SO-1141 |
| Rate limit | 25 calls in one message: 20 ok, 5 rate-limit errors with retry seconds | ChatGPT caps about 19 tool calls per message, so 15 then 10: 5 rate-limit errors |

Both companies got SO-1141 because order numbers are per company (each has the same 140 seeded orders), and Northwind's orders are in its own database.

## Screenshots

- `claude.png`, `claude-draft.png`, `claude-ratelimit.png`
- `chatgpt.png`, `chatgpt-draft.png`, `chatgpt-ratelimit.png`

## Client notes

- **ChatGPT and the rate-limit error:** ChatGPT labels our rate-limit result as `INVALID_ARGUMENT`, but it still shows our message, including the number of seconds to wait. The server returns the standard MCP tool result with `isError: true` (no client-specific code), so the label is ChatGPT's own. The model still gets the text it needs to retry, so I changed nothing.
- **ChatGPT's tool-call cap:** about 19 tool calls per message, so the rate limit needed two messages. Claude made all 25 in one. Clients may also run "parallel" calls one after another, so the proof with truly simultaneous calls is the unit test (25 at once: exactly 20 allowed).

## My decisions

### Hyperdrive: Northwind shares step 10's config

- **Decision (2026-12-18):** step 11 binds `HYPERDRIVE_TENANT_NORTHWIND` to step 10's existing Hyperdrive config, `learn-mcp-step-10-tenant-northwind`. It does not get its own `learn-mcp-step-11-tenant-northwind`. The shared tenant has its own new config, `learn-mcp-step-11-db`, on the shared project's `step-11` branch.
- **Why:** the Cloudflare account hit its limit of 10 Hyperdrive configs. Creating `learn-mcp-step-11-db` used the last free slot, and the Northwind create failed. Each of the other nine is bound by the deployed version of one of steps 06 to 10, so deleting any of them would break a step that is still live for grading. I chose not to retire any step.
- **Why it is acceptable for this step:** step 11 adds no Neon migrations. Drafts and rate limits live in Durable Objects, so Northwind's `step-10` branch already has the schema step 11 needs.
- **The cost:** the one-branch-per-step rule is broken for Northwind only. Deployed steps 10 and 11 use the same Northwind branch, so step 11's Northwind Retail company was seeded there (under its own new company ID; step 10's Northwind company is untouched). The Northwind `step-11` branch is unused, and `.dev.vars.tenant-northwind` still points at it.
- **Tenant isolation is unchanged:** Northwind is still on its own Neon project, reached only through its own binding, as `stockroom_connector` with row-level security forced. Checked after seeding: Northwind has 0 orders in the shared database, and Riverside has 0 in Northwind's.
- **When to undo it:** the first later step that migrates Northwind's database needs its own config, so a Hyperdrive slot has to be freed then.

### Server dates are UTC

All dates and times on the server are UTC: an order or draft with no date uses today's date in UTC, a future date means more than one day after today in UTC, draft `updated_at` times are ISO timestamps in UTC, and the 24-hour clean-up and the one-minute rate-limit window are measured on the server's UTC clock. `compatibilityDate` is 2026-12-18, the day step 11 was created in UTC.

## Practice

Practice:

## Reflection

- What I learned: a Durable Object gives each user in each company their own consistent state, and naming it from the verified token keeps users and companies apart.
- What was hard, and how I got past it: the account's limit of 10 Hyperdrive configs blocked Northwind's new config, so I checked which configs every live step uses and reused step 10's instead of breaking a step.
- What I will learn next on my own: how Queues (step 12) carry the tenant envelope into background work.
