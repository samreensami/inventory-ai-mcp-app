**Live MCP URL:** https://learn-mcp-step-07.techbitz-ai-solutions.workers.dev/mcp

# Step 07 notes: multi-tenancy

## Test accounts

I tested with two users, each signed in to a different company. I refer to them as **N** and **S** here, and I've left out their real sign-in details.

| User | Company | Tier | Where the data lives | Client |
| --- | --- | --- | --- | --- |
| N | Northwind Retail | Enterprise | Northwind's own dedicated Neon database, reached through the tenant router | Claude |
| S | S's own company | Shared | Shared tables on the `step-07` Neon branch, under row-level security | ChatGPT |

S's company was seeded with the demo sales on the shared `step-07` branch with `npm run db:seed -- --org <S's company id> --env-file .dev.vars.step-07`. The seed copied 140 orders, 8 customers and 10 products.

## What was tested and how each client answered

### Claude: N in Northwind Retail (enterprise)

1. **`list_my_companies`**: one company, Northwind Retail, role `admin`, marked as the current connection.
2. **Order count** (`get_sales_summary` by customer): **140 orders**, 2,415,160 revenue, 8 customers, top customer Karachi Foods.
3. **Write** (`create_order`): one order for Bolan Store, 2 × Sunflower Oil 5L at the list price of 3,190, recorded as **SO-1141**, total 6,380.
4. **Order count again** (`list_orders`): **141 orders**, 2,421,540 revenue. The new order was saved only in Northwind's database.

### ChatGPT: S in the shared tier

1. **`list_my_companies`**: **1 company**, S's own. Northwind Retail is not listed.
2. **Order count**: **140 orders**. That is the seeded demo data, which doesn't include N's new order SO-1141. So N's write never showed up for S.
3. **Cross-company request**: asking for "Northwind Retail" came back as **not found**. S can't see that another company exists, let alone read its data.

### What this shows

- Each user sees only their own company's data, in both clients and on both tiers (dedicated and shared).
- A write in one company doesn't show up in the other company.
- No tool takes a company or user ID. The company comes from the verified sign-in token, so the only way to reach another company is to sign in to it.

## Screenshots

- [claude.png](claude.png): Claude, N in Northwind Retail
- [chatgpt.png](chatgpt.png): ChatGPT, S in the shared tier, with the Northwind Retail request refused as not found

## Reflection
## - **Learned:** How one deployment can serve many companies safely: most share one database with row-level security (pool), while an enterprise customer like Northwind Retail gets its own Neon project (silo), and a tenant router picks the right one from the token. Both test companies had the same demo data, yet Northwind's new order never showed up for the other company.
- **Hard, and how I got past it:** Keeping each connection string in the right file (dev pooled, production direct, Northwind's own) and doing the setup in the right order. I got past it by checking only the ep- host names and following sign up, register the tenant, then seed.
- **Next on my own:** Fair per-company rate limits with a Durable Object counter (step 11), and turning on real email verification so invitations don't need a manual check.
-
-
-
