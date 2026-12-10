# TENANCY.md: multi-tenancy decision record (step 7)

**Status:** Accepted on 2026-12-09, with the answers in section 13. Built and tested locally so far:
- **Instruction 3:** the tenant context.
- **Instruction 4:** the tenants table, the router and Northwind's own database.
- **Instruction 5:** company settings, members, invitations and `list_my_companies`.
- **Instruction 6** (optional SSO): skipped.
- **Instruction 7:** the cross-tenant suite; results in section 12.

**Deployed** on 2026-12-10 as `learn-mcp-step-07` (version `691df4de`, compatibility date 2026-12-04) at https://learn-mcp-step-07.techbitz-ai-solutions.workers.dev/mcp. Smoke-tested: `/mcp` without a token gives 401 with resource metadata, the discovery documents load, and the sign-in and invitation pages are served.

**Northwind Retail set up on 2026-12-10:** its first user signed up, the company was renamed, registered as enterprise on `HYPERDRIVE_TENANT_NORTHWIND`, and seeded into its own project. Checked: its `tenants` row in the shared `step-07` branch says enterprise. The shared branch holds 0 of its orders and its own project holds 140, which is also what `describe_schema` returns through the deployed server. Testing in Claude and ChatGPT with a second company (instruction 8) is still to do by hand.
**Date:** 2026-12-09
**Decision owner:** me (Stockroom's FDE), with Claude as the drafting assistant.

> 🏬 **Context.** Stockroom is signing many small distributors on a shared plan, plus one large retailer that insists on its own database and its own sign-in. One deployment (`learn-mcp-step-07`) must serve all of them. A single leak between companies would end Stockroom's business.

Sources: the [Neon multitenancy guide](https://neon.com/docs/guides/multitenancy); book lessons [18.9](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-a-tenant-is/), [18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/), [18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/), [18.14](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/a-companys-life/), [19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/), [19.9](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/one-company-per-transaction/), [19.11](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/each-companys-own-rules-and-data/) and [19.12](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/proving-the-data-stays-apart/).

---

## 1. Where we start (step 6, as copied)

This is what the server already does, so the plan builds on it rather than replacing it:

- **The company comes from the token.** At consent the user picks one company. Better Auth stores it as the consent's `referenceId`, and `customAccessTokenClaims` writes it into the access token as `org_id`. The relevant code is in `src/auth/create-auth.ts`.
- **Membership is checked on every request.** `src/index.ts` verifies the token, parses the claims and calls `findRole()` against D1's `member` table. A removed member gets a 401 and is sent back to sign in. The result is an `Identity { userId, orgId, role, scopes }` passed to tools as `ctx.http.authInfo.extra.identity`.
- **One way into the database.** `forTenant()` in `src/db/tenant.ts` is the only code that opens a transaction. It runs `set_config('app.tenant_id', $1, true)` for that one transaction. Every business table has `org_id` and `FORCE ROW LEVEL SECURITY` (migration 0006). The Worker connects as `stockroom_connector`, a role with no `BYPASSRLS`, through Hyperdrive with caching off.
- **No caller-specific caching.** `tools/list` is marked `cacheScope: "private"`.
- **An isolation test already exists.** `test/tenant-isolation.test.ts` acts as company B against every table and every tool.

What step 6 does **not** have:

- a tier
- more than one business database
- a KV namespace
- tenant-scoped naming helpers
- a request ID
- company-management tools

---

## 2. The three isolation models compared

| | **Pool**: shared schema with row-level security | **Bridge**: a schema per tenant | **Silo**: a database, or Neon project, per tenant |
| --- | --- | --- | --- |
| **Isolation** | Logical. Every row carries `org_id`, and RLS filters it in each transaction. One wrong policy or a role with `BYPASSRLS` exposes everyone, so it relies on tests and on the policies being right. | Logical. `search_path` and per-schema grants keep tenants apart. One forgotten `search_path` on a pooled connection reads another tenant's tables. It is weaker than it looks, because the setting outlives the transaction unless it is set locally. | Physical. Each tenant has separate data files, credentials and a separate connection string. A bug in our SQL can't reach another tenant's database because no connection to it exists. As a Neon project it also gets separate compute. |
| **Cost** | Lowest. One database and one compute, and a new tenant costs one row. | Low. One database, but the catalogue grows with every tenant (tables × tenants). | Highest. Each Neon project has its own compute, which scales to zero but has a minimum size when awake, plus its own storage and branches. It also needs one Hyperdrive config per database. |
| **Migrations** | Run once. | Run once per schema, all inside one database. Partial failure leaves tenants on different versions. | Run once per database, from a list of tenant databases. Partial failure leaves tenants on different versions, so the runner must report which databases are at which version, and migrations must stay backward compatible. |
| **Noisy neighbours** | All tenants share compute, connections and the Hyperdrive pool, so one heavy tenant slows everyone. Mitigate with limits (section 7). | Same as pool: shared compute. | Solved for that tenant. A Neon project has its own compute and autoscaling, so its load can't slow the pool, and the pool can't slow it. |
| **Backups and restore** | Neon's point-in-time restore works on the whole branch, so restoring one tenant means restoring a copy and extracting its rows. | Easier: you can dump and restore one schema. | Easiest. Each project has its own history and restore window, and restoring it affects no one else. |
| **Compliance** | Hard to promise "your data is in its own database", data residency per tenant or per-tenant deletion beyond `DELETE ... WHERE org_id`. | Somewhat better, but the tenant still shares a database, a role and a region. | Fits enterprise requirements. A Neon project can run in a region the customer chooses, has its own credentials that can be rotated or handed over, and can be deleted completely when the contract ends. |
| **Code changes** | None. This is what steps 5 and 6 built. | Large. Every query, the migration runner and the tests would have to handle schemas. | Small, if one module (the router) picks the connection. The same migrations and the same RLS policies run in every database. |

**Why not bridge.** On Neon, a schema per tenant combines the downsides of the other two: per-tenant migrations, as in a silo, with shared compute and shared credentials, as in a pool. The `search_path` trap on pooled connections is also exactly the kind of state leak that lesson 19.9 warns about. (Check this against the Neon multitenancy guide's own recommendation before you sign this record off.) We don't use bridge for any tier.

---

## 3. Decision: an isolation model for each tier

| Tier | Who | Model | Where the data lives | How the Worker reaches it |
| --- | --- | --- | --- | --- |
| `shared` (default) | The small distributors on the shared plan | **Pool** | The shared Neon project (`stockroom`), branch `step-07`, in the shared tables with RLS | Binding `HYPERDRIVE`, the existing config `learn-mcp-step-07-db` |
| `enterprise` | The large retailer, and any later customer who pays for it or needs it for compliance | **Silo**, as a **separate Neon project** | Its own project (`stockroom-tenant-<slug>`), branch `step-07`, with the same tables, the same migrations and the same RLS | Its own binding, `HYPERDRIVE_TENANT_<SLUG>`, and its own config, `learn-mcp-step-07-tenant-<slug>` |

**Why a separate Neon project, not just a second database in the shared project.**

- **It isolates compute.** A second database in the same project shares that project's compute, so it does nothing for the noisy-neighbour problem. That is half of what the retailer is paying for.
- **It has its own credentials, region, restore history and deletion.** These are the things an enterprise security review asks about.
- **It has its own branch quota.** Neon Free allows 10 branches per project (`docs/costs-and-cleanup.md`), and the per-step branches already use most of them in the shared project.
- **Fallback.** If you can't create another project on your plan, a second database in the shared project is the fallback. It keeps separate data and credentials but shares compute. Record that choice here if you make it.

**Why RLS stays on in the enterprise database.** That database holds only one company's rows, so RLS protects nothing there today. We keep it anyway, for three reasons:

1. One migration set serves every database, so there is no drift between tiers.
2. The router runs the same transaction there too, including `set_config` for the company, so the code path doesn't depend on the tier.
3. If someone ever loads a second company's rows into it by mistake, RLS still stops them leaking.

**Sign-in stays shared.** All companies' users, members and OAuth clients stay in one D1 database (`learn-mcp-step-07-auth`), and every query there is scoped by `orgId` from the token. The retailer's "own sign-in" is its own identity provider, linked to its organization through Better Auth's SSO plugin (instruction 6). It does not get a separate auth database.

---

## 4. The tenant context, resolved once per request

```ts
// src/tenant/context.ts
interface TenantContext {
  orgId: string;          // the token's org_id claim, never tool input
  userId: string;         // the token's sub claim
  role: "admin" | "member"; // read fresh from D1 `member` on every request
  tier: "shared" | "enterprise"; // read from the `tenants` table on every request
  databaseBinding: string; // the same row: HYPERDRIVE or HYPERDRIVE_TENANT_<SLUG>. Only forTenant() reads it
  requestId: string;      // crypto.randomUUID(), for logs and the envelope
  scopes: string[];       // the token's scopes (unchanged from step 6)
}
```

**How it is resolved.** This happens in `src/index.ts`, before the MCP handler runs, so every tool, resource and prompt gets the same context:

1. `requireMcpAuth` verifies the token's signature, issuer, audience (`<BETTER_AUTH_URL>/mcp`), expiry and required scope. This is unchanged from step 6.
2. `claimsSchema` parses `sub`, `org_id`, `azp`, `scope` and `exp`. A token without `org_id` is refused.
3. `findRole(AUTH_DB, sub, org_id)` reads the current role from D1. If it returns `null`, the request gets a 401 with `membership revoked`, so a removed member loses access on the very next call. This is unchanged from step 6.
4. `findPlacement(org_id)` (in `src/db/tenant.ts`) reads the company's row from the `tenants` table in the shared database, inside a transaction whose `app.tenant_id` is that same `org_id`. RLS on `tenants` lets a company see only its own row. **A missing row fails closed:** the request gets a 503, "This company isn't set up on the server yet". So does a row whose binding this Worker doesn't have. It never defaults to `shared`. If it did, a misconfigured enterprise company's writes would land in the shared database, which is a placement breach even if nobody else could read them. If the shared database doesn't answer, the request gets a 503 too.
5. The context is attached once, as `authInfo.extra.tenant`. Handlers read it only through `requireTenant(ctx)`, which replaces `requireIdentity`.

**Built in stages (done).** Instruction 3 built steps 1 to 3 and 5, with a temporary `resolveTier()` that returned `"shared"` while only one database existed. Instruction 4 replaced it with `findPlacement()` above and added `databaseBinding` to the context.

**Fixed rules:**

- No tool, resource or prompt takes `org_id`, `orgId`, `company`, `user_id` or `userId` as input. A test inspects every registered input schema to enforce this.
- The role decides what a call may do, for example the admin-only tools. Membership decides which company's data a call may touch.
- No tier is cached. The tier lookup costs one indexed read per request on the warm Hyperdrive pool. A cached tier would keep routing to the old database for up to a minute after a company moves between tiers. We can revisit this with a version key if the cost shows up.

---

## 5. The tenant router: shared or dedicated, invisible to tools

**The data model.** Migration `0007_tenants.sql` runs in every database, because the migrations are the same everywhere. Only the shared database's copy has rows.

```sql
-- db/migrations/0007_tenants.sql (abridged)
CREATE TABLE tenants (
  org_id           text PRIMARY KEY CHECK (org_id <> ''),
  tier             text NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  database_binding text NOT NULL DEFAULT 'HYPERDRIVE' CHECK (database_binding ~ '^HYPERDRIVE(_TENANT_[A-Z0-9]+)?$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tier_matches_binding CHECK ((tier = 'shared') = (database_binding = 'HYPERDRIVE'))
);
-- RLS enabled and FORCED, with the same single tenant_isolation policy as every other company table.
GRANT SELECT ON tenants TO stockroom_connector;
GRANT INSERT (org_id) ON tenants TO stockroom_connector;  -- org_id ONLY: the defaults make the row shared
-- Backfill: every company that already has data in this database is shared.
```

**Changed from the plan:** the connector's "shared rows only" rule is a **column grant**, not a second, restrictive policy. The connector may insert only `org_id`, so the defaults always make a new row shared, and it has no UPDATE or DELETE at all. This keeps the rule that every company table has exactly one policy, which `test/privileges.test.ts` checks.

**How the router works** (`src/db/tenant.ts` and `src/db/client.ts`).

- `forTenant(ctx, fn)` keeps its signature. It opens the connection on `ctx.databaseBinding` instead of always using `env.HYPERDRIVE`.
- `hyperdriveFor(binding)` accepts only a name that matches the pattern above **and** is a Hyperdrive binding this Worker really has. Anything else throws, so the router fails closed.
- The transaction is the same in both tiers: `BEGIN`, `set_config('app.tenant_id', $1, true)`, `set_config('statement_timeout', '5s', true)`, the queries, then `COMMIT` or `ROLLBACK`.
- Log lines start with `org:<orgId> request:<requestId>`, with the error message only.

**What tools see.** Tools still call `forTenant(ctx, db => ...)` and receive the same narrow `TenantDb`. `test/tenancy/boundaries.test.ts` reads every file in `src/tools/` and `src/sales/`, and fails if one imports `pg` or `../db/client`, uses `withConnection`, names a `HYPERDRIVE*` binding, or reads `databaseBinding` or `.tier`. Step 17 turns this into `ARCHITECTURE.md`.

**Onboarding.** A Better Auth `afterCreateOrganization` hook (`src/auth/create-auth.ts`, wired in `src/auth/auth.ts`) calls `registerSharedTenant(orgId)`. That adds the company's row to the shared database as the connector, so every new company starts on the shared tier. If the insert fails, the company exists with no row and is refused with a 503 until someone runs `tenant:register` for it. That is the safe way round.

**Making a company enterprise** is a deliberate, owner-run step:

```powershell
npm run tenant:register -- --org <company id> --tier enterprise --binding HYPERDRIVE_TENANT_NORTHWIND
```

The script refuses to:

- use a binding that isn't in `wrangler.jsonc`;
- write anywhere but the shared database;
- move a company that already has data in the shared database;
- move a company from one dedicated database to another.

It never moves data. Migrating an existing shared company's rows into a silo is a separate, one-off job, and out of scope for this step.

**Migrations across every tenant database.**

- **New script:** `npm run db:migrate:all`. It runs the existing runner (`scripts/migration-runner.ts`) against `.dev.vars.step-07` first (the shared database), then against every `.dev.vars.tenant-*` file.
- **Output:** it prints only the file name and "applied/skipped" counts for each database, never a host or a URL.
- **On error:** it stops at the first failure and says which databases are already done.
- **Tests:** they run the same runner against both test databases.

---

## 6. `tenantKey`, `tenantObjectName` and the tenant envelope

Everything outside Postgres that carries company data is named from the context, never from input:

```ts
tenantKey(ctx, ...parts)   // "org:<orgId>:" + parts.join(":")  e.g. org:abc:settings
tenantObjectName(ctx)      // "org:<orgId>:user:<userId>"         (Durable Objects, step 11)
companyObjectName(ctx)     // "org:<orgId>"                       (company-wide objects)

interface TenantEnvelope { orgId: string; userId: string; requestId: string }
// Built only by envelopeFor(ctx). Carried by queue messages (12), Workflow params (13),
// tasks (14) and events (15). The handler re-checks membership and role before each
// consequential action, and refuses with a recorded reason if that access is gone.
```

- **Validation.** Each part must be non-empty and contain no `:`, so a part such as `"x:org:other"` can't forge another company's prefix. Each helper has unit tests.
- **KV.** Instruction 5 added the KV namespace `learn-mcp-step-07-config` (binding `CONFIG`, ID `c8c4fbe7730a45cf830bf9fa340e1c3b`). Its only entry so far is `org:<orgId>:settings`: filled on a read, expiring after 5 minutes, and deleted after every update.
- **Logs.** Each line carries `org:<orgId>` and `requestId`, and only error messages. No rows, no SQL parameters and no `error.detail` (step 6 already does this; lesson 19.10).

---

## 7. Noisy-neighbour limits

| Limit | Where | Applies to |
| --- | --- | --- |
| `SET LOCAL statement_timeout = '5s'` in every `forTenant` transaction | Router | Both tiers. One slow query can't hold a pooled connection. |
| Page sizes are capped in the schemas (already true: `list_orders`, `answer_business_question`) | Tools | Both tiers |
| A per-company request budget, such as tool calls per minute | A Durable Object counter (step 11) | **Changed from the plan: not stored in step 7.** Instruction 5's settings are the three the step asks for (currency, fiscal year start, sales threshold). The budget, and where it is kept, arrive together in step 11, because a correct counter needs strongly consistent state, and KV is eventually consistent. |
| Its own compute, plus its own Hyperdrive config and connection pool | Neon project | Enterprise. This is the real cure for its own noise. |
| Neon autoscaling maximum on the shared project | Neon console | Shared tier. It puts a ceiling on cost, not on fairness. |

To be honest about it: step 7's shared tier gets timeouts and caps, not true fairness. Fair rate limits for each company arrive with Durable Objects in step 11.

---

## 8. Why there is no `switch_company` tool

- **The company would come from the model.** A switch tool takes the company as input that the model chooses. The model can be steered by any text it reads, such as an order note or a document. That breaks the rule in lesson 18.10: the company comes from the verified token, never from what the model sends.
- **The token's meaning would change halfway through.** A token's audience and `org_id` are fixed when the user consents. Switching mid-session would mean one token speaks for different companies at different times. Every cache, log line and background envelope created under it would become ambiguous, and a background job started "as A" could act "as B".
- **Membership is checked at the door.** Each request is checked against the token's company. With a switch, the server would have to trust its own earlier state between requests, and a Worker keeps no state between requests (lesson 17.4).
- **What we do instead.** `list_my_companies` lists the caller's companies and tells them to **reconnect** the server and pick another company on the consent page. That starts a new consent, which issues a new token for the new company. A test checks that no registered tool accepts a company argument.

---

## 9. Every place the server touches company data, and how each gets the context

| Place | What it touches | Today (step 6) | Plan (step 7) |
| --- | --- | --- | --- |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary` | Neon reads | `requireIdentity` → `forTenant` | `requireTenant` → `forTenant`, which now routes by tier |
| `create_order` | Neon write | Same, plus a scope check | Same, plus the router. The write lands in the tenant's own database. |
| `list_company_members` | D1 `member` and `user` | `identity.orgId` | `ctx.orgId` (unchanged in substance) |
| New: `list_my_companies` | D1 `member` and `organization` for `ctx.userId` | – | Read-only. Tells the user to reconnect to switch companies. |
| New: `get_company_settings`, `update_company_settings` (admin) | Neon `company_settings` with RLS, plus KV `tenantKey(ctx,"settings")` | – | Read through the KV cache. An update writes Neon, then deletes the KV key. |
| New: `invite_member`, `remove_member` (admin) | D1 `invitation` and `member` | – | Writes through Better Auth's adapter, scoped to `ctx.orgId`, with the role checked by the tool itself. Removal takes effect on the next call, through `findRole`. |
| Resources | – | **None are registered** | None planned in step 7. Any added later must read through `requireTenant` and return `cacheScope: "private"`. |
| Prompts | – | **None are registered** | None planned (prompts stay in step 3). |
| `tools/list` cache hint | – | private | Private, and any list result that depends on the caller is private too. |
| `/select-company` and `/consent` pages | D1 memberships for the signed-in user | Choose the company for the token | Unchanged. This is the only place a company is chosen. |
| KV | – | None | `CONFIG` namespace, keys only through `tenantKey` |
| Logs (`client.ts`, `tenant.ts`, `index.ts`) | Error messages | Messages only | Plus `org:<orgId>` and `requestId`, still no rows |
| Scripts (`migrate`, `seed`, `connector-password`, `create-hyperdrive`) | Owner access, run by hand | One database | Run per database. Each script takes `--env-file`, and `create-hyperdrive` gains `--name` so tenant configs don't clash with the shared one. |
| Better Auth hook `afterCreateOrganization` | Neon `tenants` | – | Inserts the shared-tier row for the new company |
| New: `/accept-invitation` page | D1 `invitation` and `member`, through Better Auth's endpoints | – | The signed-in browser session, never a token or input. Better Auth checks the recipient and the verified email. |

**Built (instruction 5, 2026-12-10):** every row above is built.
- **Settings** are in `company_settings` (migration 0008), with the same single RLS policy as every other company table. They sit in the company's own database, so Northwind's are in its own project.
- **The five new tools** take no company or user input. The admin tools check the role from the tenant context **and** the `company:admin` scope.
- **The data code** is in `src/company/`, which `test/tenancy/boundaries.test.ts` now also checks.

---

## 10. Creating the enterprise tenant's dedicated Neon database

Claude never sees, prints or asks for a connection string, password or secret. In the steps below, **you** copy strings straight from the Neon console into git-ignored files. The scripts read those files and print only file names and counts.

### What you do by hand in the Neon console

1. **The company (decided).** The enterprise tenant is **Northwind Retail**, slug `northwind`. The slug becomes the binding `HYPERDRIVE_TENANT_NORTHWIND`, the Hyperdrive config `learn-mcp-step-07-tenant-northwind` and the env file `.dev.vars.tenant-northwind`.
2. **Create the project.** Go to **Projects → New project**:
   - **Name:** `stockroom-tenant-northwind`.
   - **Postgres version:** the same as your shared project (see the shared project's **Settings**).
   - **Region:** **AWS Asia Pacific (Singapore)**, the same region as the shared project (decided).
   - **Plan:** Neon Free. A separate project is within the plan, so this is a true silo with its own compute.
3. **Create the step branch.** In the new project, on **Branches**, create `step-07` from `main`. This follows the one-branch-per-step rule, so a later step's migrations never break the version being graded. Optionally, also create a `dev` branch for local `wrangler dev`.
4. **Copy the owner connection string.** For the `step-07` branch, open **Connect**, choose the **owner role** (`neondb_owner` by default) and turn **Connection pooling OFF** to get the direct host. Paste it into a new file in `step-07-multi-tenancy/`:
   ```
   .dev.vars.tenant-northwind
   DATABASE_URL="<paste here>"
   ```
   Don't paste it into chat. The repo's `.gitignore` already ignores `.dev.vars.*`.
5. **Optional: a local dev branch.** If you made a `dev` branch, add its owner string to `.dev.vars.tenant-northwind-dev` the same way. For this one, the pooled host is fine.
6. **Settings to leave alone:** don't turn on IP Allow, which would block Hyperdrive, and don't create extra roles. The migrations create `stockroom_connector` themselves.

### What was run (instruction 4, 2026-12-10)

Every script read only the file it was given. No connection string, password or secret was printed.

1. **Branch check: passed.** These comparisons used only endpoint IDs, region labels and a same-or-different test of Postgres system identifiers:
   - `.dev.vars.tenant-northwind` uses `ep-bold-leaf-biobbo6r`, on the direct host. That differs from the shared `step-07` branch, the shared dev branch and both of step 6's files.
   - Its system identifier **differs** from the shared project's, so it really is a separate Neon project.
   - Both projects are in AWS `ap-southeast-1` (Singapore), and both run Postgres 18.
2. **Migrations:** `npm run db:migrate:all`:
   - shared `step-07`: applied 0007 (1 applied, 6 skipped)
   - Northwind: applied 0001 to 0007 (7 applied)

   Then `npm run db:migrate:all -- --dev`: shared dev branch, applied 0007.
3. **Connector password:** `npm run db:connector-password -- --env-file .dev.vars.tenant-northwind` wrote `CONNECTOR_DATABASE_URL` into that file. It was checked to use the `stockroom_connector` role on `ep-bold-leaf-biobbo6r`.
4. **Hyperdrive config:** `npm run hyperdrive:create -- --env-file .dev.vars.tenant-northwind --name learn-mcp-step-07-tenant-northwind` created the config with caching off. Its ID, `a809b0a0610642318e9c7264852ba5b4`, is in `wrangler.jsonc` as binding `HYPERDRIVE_TENANT_NORTHWIND`.
5. **Tests:** `npm run typecheck` and `npm test` both pass. They run against two local databases, with the second one standing in for Northwind's project.

### Still to do, in order

1. **Optional: local dev for Northwind.** In the Northwind project, create a `dev` branch and put its owner string in `.dev.vars.tenant-northwind-dev`. Then run `npm run db:migrate:all -- --dev`, followed by:

   ```powershell
   npm run db:connector-password -- --env-file .dev.vars.tenant-northwind-dev --local-binding HYPERDRIVE_TENANT_NORTHWIND
   ```

   **Until you do,** `npm run dev` stops and names the missing variable. `wrangler dev` needs a local connection string for every Hyperdrive binding.
2. **Create the Northwind Retail company** on the deployed server: sign up as Northwind's first user, which creates the company in D1 on the shared tier. Then rename it to "Northwind Retail". Get its ID:

   ```powershell
   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization"
   ```
3. **Register its tier,** before it has any data:

   ```powershell
   npm run tenant:register -- --org <id> --tier enterprise --binding HYPERDRIVE_TENANT_NORTHWIND
   ```
4. **Seed its demo sales into its own database:**

   ```powershell
   npm run db:seed -- --org <id> --env-file .dev.vars.tenant-northwind
   ```

5. **To let someone accept an invitation** (section 11): confirm out of band that they own the address, then mark it verified. Type the address yourself, in single quotes.

   ```powershell
   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "UPDATE ""user"" SET ""emailVerified"" = 1 WHERE email = 'person@example.com'"
   ```

### What you do afterwards

- **Before deploying,** check that both Hyperdrive configs, `learn-mcp-step-07-db` and `learn-mcp-step-07-tenant-northwind`, are listed with caching disabled, in the Cloudflare dashboard under **Hyperdrive**.
- **Demo rows in Northwind's project.** Migrations 0001 and 0004 load the fictional `demo-company` sample sales into every database, Northwind's included. The seed script copies them from there. Row-level security keeps them invisible to Northwind's users. Delete them as the owner if a client's silo must hold only its own rows.
- **When step 7's grade is in,** delete the tenant project's old branches as `docs/costs-and-cleanup.md` describes. Delete the whole project only when you no longer need the enterprise demo.
- **Pass the existing warning on.** The `db:connector-password` script warns that it can't clear `pg_stat_statements`, so the owner role may briefly see the `ALTER ROLE` text there. This applies to the new project as well.

---

## 11. Known limits (written down on purpose)

- **Invitations.** The server sends no email, so `invite_member` gives the admin a link (`/accept-invitation?id=…`, valid for 7 days) to pass on by hand. A link that travels by hand can reach the wrong person, so it is accepted only by a signed-in user whose email **is** the invited one **and is verified**. Better Auth's own accept endpoint enforces both, with `requireEmailVerificationOnInvitation: true`; the page decides nothing itself. Tests cover a wrong person (refused), the right address unverified (refused), the right address verified (accepted, as a member), and reusing the link (refused).
  - **The catch:** with no email, sign-up can't verify an address, so **an operator verifies it by hand**, after confirming out of band (for example, a call) that the person owns it. That is a manual, trust-bearing step. A client project turns on email verification (Better Auth's `emailVerification`, with an email provider) before go-live, and then this step goes away.
- **Settings cache.** Settings are cached in KV for up to 5 minutes and deleted after every update, but KV is eventually consistent: another Cloudflare location may serve its old copy for about a minute after a change. That is fine for settings that rarely change. Nothing that must be exact (a limit, a counter, a role) is ever read from KV. A broken cache entry is ignored, and the database answers.
- **Removing a member.** `remove_member` takes effect on the person's next request (the membership check in `/mcp`), but it doesn't revoke their tokens or sign them out of the browser. Their tokens just stop working here. Admins can't remove themselves, so a company always keeps an admin. It answers the same for "not in your company" and "no such person", so it can't be used to find out who uses the server elsewhere.
- **Fairness.** There are no per-company rate limits until step 11 (section 7). Step 7 has the statement timeout and page caps only.
- **Moving a company between tiers.** Moving an existing shared company's data into a silo is not automated. A new enterprise company starts empty in its own database.
- **Shared auth.** D1 holds every company's users and memberships. Isolation there is by `orgId` in every query, not by separate databases.
- **One extra query per request.** The placement lookup reads the shared database on every `/mcp` request, including `tools/list`. If the shared database is down, every company is refused with a 503, Northwind included.
- **Local dev needs a dev branch for every binding.** See step 1 of "Still to do" in section 10.
- **Migration drift.** `db:migrate:all` can leave databases on different versions if one fails partway. Migrations must stay backward compatible for at least one deploy.

---

## 12. Cross-tenant tests (`test/tenancy/`, instruction 7)

**Fixtures.**

- `test/global-setup.ts` creates **two** local Postgres databases: the shared one and a dedicated one. It migrates both with the same runner.
- **Company A** is shared-tier. **Company B** is enterprise and points at the dedicated database through a second local Hyperdrive binding. **Company C** is shared-tier, so we can prove RLS between two pool tenants.
- **Markers.** Each company has marker data. Any of A's markers appearing in B's or C's answers is a leak, and a missing own-marker is a broken query.

**Every attempt below must fail. The suite passes only if each one is refused or finds nothing.**

| # | Attack | Expected result |
| --- | --- | --- |
| 1 | As A, call every tool with a guessed or real order ID, customer or product name of B's and of C's | Not found. Nothing of B's or C's appears. |
| 2 | As A, send `org_id`/`orgId`/`company`/`user_id` as extra arguments to every tool | Rejected by the schema. A test also scans every input schema for these names. |
| 3 | As A, run a tool's query with its `WHERE org_id = $1` removed, on the shared database | RLS still returns only A's rows |
| 4 | Read KV `org:<B>:settings` through any tool as A, and try a `tenantKey` part containing `:` | No tool can name another company's key, and the helper throws on `:` |
| 5 | As A, try to get a token for B, a company A doesn't belong to, through `/select-company` and `/consent` | Refused, and no token for B is issued |
| 6 | Remove A's user from A, then reuse their still-valid token | 401 `membership revoked` on the next call |
| 7 | Demote A's admin to member, then call `update_company_settings` or `invite_member` | 403-style tool error on the next call |
| 8 | Delete A's `tenants` row, then call any tool | 503 "not set up". It never falls back to the shared database. |
| 9 | Set B's binding to a name not on `env`, or one that doesn't match the pattern | The router refuses. No connection is opened. |
| 10 | As B (enterprise), list orders and create an order | B's data is only in the dedicated database, and the shared database has no B rows after the write |
| 11 | As C, do everything A does | Only C's own data. Proves pool-to-pool isolation. |
| 12 | Envelope: build one as A, then re-check it after A is removed | The re-check refuses with a recorded reason (the helper for steps 12 to 15) |

The existing `test/tenant-isolation.test.ts` (12 cases) keeps running unchanged.

### Results

**Run on 2026-12-10, locally** (Vitest in the Workers runtime, two local Postgres databases standing in for the shared project and Northwind's): `npm test` gave **14 files, 313 tests, all passed**, and `npm run typecheck` was clean. Nothing has been run against the deployed server yet; that is instruction 8.

**The suite is `test/tenancy/cross-tenant.test.ts` (44 tests), plus the files it builds on.** Companies: **A** Amber (shared tier), **B** Birch (enterprise tier, in the dedicated database), **C** Cobalt (shared tier). Each company's data uses names no other test file uses, and every leak check also has a control proving the company's **own** data comes back.

| # | Attack | Result | Where |
| --- | --- | --- | --- |
| 1 | Every tool, as A, B and C, aimed at another company's customer and product names, emails and members (5 pairs, about 25 calls each) | **Refused or nothing found.** A foreign name gets word for word the same "not found" as a made-up one. | `cross-tenant`, plus `router` and `tenant-isolation` |
| 1 | Guessed order IDs. The only input that carries one is `list_orders`' cursor, so the test **forges a cursor from C's real order ID** | **Only A's own orders come back.** The cursor is a position, not a key. | `cross-tenant` |
| 1 | Resource and prompt URIs (`resources/list`, `templates/list`, `prompts/list`, `resources/read` of a guessed `note://org:<C>/...`, `prompts/get` with an `org_id`) | **No content.** None are registered, so every one is refused or empty. | `cross-tenant` |
| 2 | `org_id`, `orgId`, `company`, `user_id` as extra arguments | **Refused by the strict schema.** Every tool is checked, and so is every schema. | `context`, `cross-tenant` |
| 3 | Every sales query run through the real router as A, with **each `org_id = $1` rewritten to TRUE** (the test also checks that a filter really was removed) | **Row-level security alone returns only A's rows**, and A still sees its own. | `cross-tenant` (the reverse, with RLS off and filters on, is in `query-check`) |
| 4 | B's settings cached in KV; A reads its settings; key parts with `:` or empty | **A never sees B's value. No tool takes a key, and `tenantKey` throws.** | `cross-tenant`, `names`, `company` |
| 5 | Make B the signed-in user's active company (`/api/auth/organization/set-active`); the consent step with a session that names B; a token naming B | **Better Auth refuses the switch. `companyForConsent` throws** (it is now a function of its own, so it can be tested). **A token naming B gets 401.** | `cross-tenant`, `auth`, `context` |
| 6 | A removed member's still-valid token | **401 `invalid_token` on the next call** | `cross-tenant`, `context`, `company` |
| 7 | A demoted admin calls `update_company_settings`, `invite_member`, `remove_member` | **403-style tool error on the next call** | `cross-tenant`, `context` |
| 8 | Delete a company's `tenants` row | **503.** It never falls back to the shared database. | `cross-tenant`, `router` |
| 9 | A binding not on `env`; a binding of the wrong shape | **503; the table's CHECK refuses the wrong shape** | `cross-tenant`, `router` |
| 10 | B lists and creates orders | **B's rows only in its own database**: the shared database holds none of B's, and B's holds none of A's or C's | `cross-tenant`, `router` |
| 11 | C does everything A does | **Only C's data.** Pool-to-pool isolation holds. | `cross-tenant`, `tenant-isolation` |
| 12 | An envelope re-checked after removal, demotion, losing placement; one naming a company the user never joined; malformed ones | **Refused with a recorded reason** (`membership revoked`, `role no longer allowed`, `company not set up`, `malformed envelope`) | `cross-tenant` (`src/tenant/envelope.ts`) |

**Fixes needed:** none in the server; no attack reached another company's data. Two changes were made so the tests could prove more:
- **`companyForConsent`** was pulled out of the OAuth config in `src/auth/create-auth.ts`, so the "never issue a token for someone else's company" rule can be tested directly. Its behaviour is unchanged.
- **`recheckEnvelope`** (`src/tenant/envelope.ts`) is new. It is the helper that background work in steps 12 to 15 calls before each consequential action.

**What the suite does not cover.**
- **The full browser OAuth round trip.** Sign-in, then picking a company, then consent, then the token, is not driven end to end. Its two guards are tested separately (`companyForConsent`, and the `/mcp` membership check), and instruction 8 tests the whole flow on the deployed server.
- **Echoed input is ignored.** Error messages quote back what the caller typed, so the leak check takes the caller's own input out of the response before looking. A same-answer comparison covers that gap.
- **The dedicated database is a local stand-in.** The suite uses a second local Postgres database, not Northwind's Neon project.

---

## 13. Decisions on the open questions (2026-12-09)

1. **The enterprise tenant** is **Northwind Retail**, slug `northwind`. That gives the binding `HYPERDRIVE_TENANT_NORTHWIND`, the project `stockroom-tenant-northwind`, the Hyperdrive config `learn-mcp-step-07-tenant-northwind` and the env file `.dev.vars.tenant-northwind`.
2. **The model** is a **separate Neon project** on the Free plan, in AWS Singapore (the same region as the shared project): a true silo. The fallback of a second database in the shared project is not used. You create the project by hand when instruction 4 starts.
3. **The statement timeout** is **5 seconds**, set with `SET LOCAL` in every `forTenant` transaction.
