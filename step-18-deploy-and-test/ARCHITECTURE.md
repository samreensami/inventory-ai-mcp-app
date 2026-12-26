# Architecture: the boundaries of this server

When an agent writes most of the code, nobody reads every line. So I decide what each part may reach, and `scripts/check-architecture.sh` fails any change that crosses a line.

**I own these rules.** An agent may propose a change to a rule. A rule and the code it governs never change together: the rule changes first, in its own commit, with the reason in `NOTES.md`.

Run the check from this folder, in Git Bash on Windows:

```bash
bash scripts/check-architecture.sh
```

The rules cover the server (`src/`) and the browser code (`widgets/`). They don't cover `scripts/` and `test/`, which connect as the database owner on purpose.

## The rules

I decided these on 2026-12-25, from what the code did that day. The numbers are the ones the check prints.

### 1. Only `src/db/tenant.ts` opens a transaction and sets the tenant

- **1a.** Only it begins, commits or rolls back a transaction.
- **1b.** Only it calls `set_config`, names `app.tenant_id` or changes the database role.
- **1c.** Only it asks `src/db/client.ts` for a connection.
- **1d.** Only `src/db/client.ts` and `src/db/tenant.ts` import the database driver (`pg`).

**Why:** the company is set for one transaction, in one place. Row-level security then hides every other company's rows. A second place could forget to set it, or set the wrong one.

**How the rest of the server reaches data:** `forTenant(ctx, (db) => …)`. It hands over a `db` that can only run queries in this company's transaction.

**Exception:** `src/imports/store.ts` may run `ROLLBACK TO SAVEPOINT import_row`. It undoes one bad row of an import without ending the transaction or changing the company.

### 2. Names that carry the company are built in one place

- **2a.** Only `src/tenant/names.ts` builds a name that starts with `org:`.
- **2b.** Only `src/company/settings.ts` uses the `CONFIG` KV store.
- **2c.** Only `src/state/client.ts` opens a Durable Object.
- **2d.** Every KV store in `cloudflare.config.ts` has a rule here.

**Why:** KV and Durable Objects have no row-level security. The name is the only thing that keeps two companies apart.

### 3. Each secret has one reader

| Secret | Only reader | Rule |
| --- | --- | --- |
| `BETTER_AUTH_SECRET` | `src/auth/auth.ts` | 3a |
| `CONFIRMATION_KEY` | `src/confirm/confirm.ts` | 3b |
| The database connection string, from Hyperdrive | `src/db/client.ts` | 3c |

- **3d.** Only `src/db/client.ts` may look up `env` by a changing name, rename it or copy it. It needs to, because each company's database has its own binding.
- **3e.** Every secret in `cloudflare.config.ts` has a rule here.

Any file may use `env` for things that aren't secret, such as the server's address.

**Why:** a secret read in one place can leak from only one place.

### 4. Which folder imports which

- **4a, 4b.** Only `src/db/tenant.ts` imports `src/db/client.ts`.
- **4c.** Only `src/server.ts` imports a tool. Any folder may use the shared helpers `src/tools/errors.ts` and `src/tools/text.ts`.
- **4d.** The browser code in `widgets/` imports nothing from the server.

**Why:** a tool is an entry point with its own permission checks. Code that calls another tool's insides skips those checks. Browser code is sent to the user's machine, so nothing from the server belongs in it.

**Exception:** `src/imports/store.ts` imports `latestAllowedDate` from `src/tools/create-order.ts`. It is one date rule that both need. A better home for it would be outside `src/tools`, as a separate change.

**Allowed, and not checked:** one tool file importing another. Two do today: `drafts.ts` and `generate-sales-report.ts`.

### 5. No tool takes a company or user ID as input

- **5a.** No tool input is called `orgId`, `userId` or a similar name (`org_id`, `company_id`, `tenant_id`, `member_id`…).

**Why:** who is calling comes only from the verified token. If a tool accepted an ID, a model could be talked into sending someone else's.

**Exception:** `list_company_members` returns a `userId` in its answer. It isn't an input.

## What a pass means

A pass means that no line of text crosses a rule. It doesn't mean the server is safe. The top of the script lists what it can't see, such as wrong code inside an allowed file. The tests cover part of that: `test/tenancy/` checks that one company can't reach another's data.
