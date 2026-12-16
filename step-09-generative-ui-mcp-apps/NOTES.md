**Live MCP URL:** https://learn-mcp-step-09.techbitz-ai-solutions.workers.dev/mcp

# Step 09 notes: generative UI with MCP Apps

## The three widgets

Each widget is a React app, built by `npm run build:widgets` into one self-contained HTML file (all JavaScript and CSS inlined, about 455 KB each), and served by the server as a `ui://` resource with the MCP Apps MIME type `text/html;profile=mcp-app`. The widgets use only the standard `@modelcontextprotocol/ext-apps` API, with nothing Claude-only or ChatGPT-only, and declare no outside domains, so they can't load or reach anything outside themselves.

| Widget | Resource | Linked tool | What the user can do |
| --- | --- | --- | --- |
| **OrdersTable** | `ui://stockroom/orders-table.html` | `list_orders` | Scroll the company's orders (number, date, customer, lines, total) and load the next page with **Show more** |
| **SalesChart** | `ui://stockroom/sales-chart.html` | `get_sales_summary` | See revenue as columns by month or ranked bars by product or customer, and switch between **Month / Product / Customer** |
| **OrderForm** | `ui://stockroom/order-form.html` | `prepare_order` (opens it), `create_order` (places the order) | Pick the customer, date, products and quantities, and click **Place order** |

**How each is linked.** Each tool is registered with `registerAppTool` and names its widget in `_meta.ui.resourceUri`, for example `_meta: { ui: { resourceUri: "ui://stockroom/orders-table.html" } }` on `list_orders`. A client that supports MCP Apps reads that resource, renders it in a sandboxed iframe and passes it the tool's result. A client without MCP Apps ignores `_meta.ui` and shows the tool's text summary, which every widget tool still returns in full beside its `structuredContent`.

**Calls from a widget back to the server.** Show more, the chart switch and Place order call `list_orders`, `get_sales_summary` and `create_order` through the host with `callServerTool`. The host sends each call to `/mcp` with the user's own token, so the server checks the company, membership and scope again, exactly as for the model's calls. No widget sends a company or user ID.

**OrderForm.** `prepare_order` only reads: it returns the company's own customers and products (up to 100 of each) and the draft the model filled in, and saves nothing. The form places the order with `create_order`, which prices every line on the server. Because `create_order` records a new order on every call, the button works once: it is disabled while the call runs and the form locks afterwards. When the result is unclear, the form asks the user to check the order list instead of offering a retry.

**Safety and size.** Names from the server are shown only as React text, never as HTML: the build fails if widget code uses `innerHTML`, `dangerouslySetInnerHTML` or similar, or mentions a client-specific API. Each tool's structured result is kept under 100 KB (hosts cut off larger results), and each widget file under 512 KB.

**Theming.** The widgets take the host's light or dark theme and its CSS variables (`--color-*`, `--font-*`, `--border-radius-*`) through `useHostStyles`, with fallbacks for hosts that send none.

## Setup on the deployed server

- Deployed as `learn-mcp-step-09`, with its own D1 database, KV namespace and two Hyperdrive configs (query caching off), pointing at the `step-09` Neon branches of the shared project and of `stockroom-tenant-northwind`.
- `BETTER_AUTH_SECRET` was sent with the first deploy from a git-ignored secrets file, which I deleted afterwards. The checks after deploy: `/mcp` without a token returns `401`, and the discovery document loads.
- Two companies, each with the demo sales (140 orders, 8 customers, 10 products) and its own sales policies (13 passages, embedded with `bge-m3`):

| User | Company | Tier | Where its data lives | Client |
| --- | --- | --- | --- | --- |
| N | Northwind Retail | Enterprise | Its own Neon project (`stockroom-tenant-northwind`, branch `step-09`) | Claude |
| S | Riverside Supplies | Shared | The shared tables (branch `step-09`), under row-level security | ChatGPT |

## What I tested

### Claude, as N (Northwind Retail, enterprise)

- **OrdersTable:** "Show me my latest orders in a table" rendered the orders table (140 matching orders, 20 shown) with **Show more**. [claude.png](claude.png)
- **SalesChart:** "Show me a chart of my sales by month" rendered the chart by month, and the **Product** switch redrew it by product. [claude-chart.png](claude-chart.png)
- **OrderForm:** the form placed **SO-1141** for **Karachi Foods**, total **2,040.00**, priced by the server. Afterwards, "list today's orders" showed exactly one order, so it was recorded once.
- Claude did **not** ask for confirmation before the form's `create_order` call.
- The widgets matched Claude's **dark mode**.

### ChatGPT, as S (Riverside Supplies, shared tier)

- **OrdersTable:** the same orders table rendered with **140 orders, latest SO-1140**. [chatgpt.png](chatgpt.png)
- **Tenant isolation:** **SO-1141**, which N had just placed in Northwind Retail, did **not** appear. Both companies were seeded with the same demo sales, so the two tables look alike; the missing SO-1141 is what shows that each company only sees its own orders.
- ChatGPT added its own **"Latest orders" summary card** below the widget, repeating the 20 orders with totals.

### Automated checks

- `npm run typecheck` and `npm test` pass: 417 tests in 20 files. They include the cross-tenant suite, which now covers `prepare_order` and the widget resources, and `test/widgets.test.ts`. That file checks that:
  - each tool links to its own widget;
  - every company gets the same widget HTML, with no company data in it;
  - a widget's call back to the server, made as another company, finds nothing of the owner's;
  - the largest results fit the payload budget.

## Client differences

| | Claude | ChatGPT |
| --- | --- | --- |
| Around the widget | The widget, then a short reply from the model | The widget, then ChatGPT's own "Latest orders" summary card repeating the rows |
| Confirmation before the form's `create_order` | None asked | Not tested yet |
| Theme | Matched dark mode | Rendered dark (see chatgpt.png) |
| Chart colour | The bars are grey: they use the host's ring colour (`--color-ring-primary`) | Not tested yet |

## Not tested yet

- The SalesChart and OrderForm in ChatGPT.
- Light mode in either client.
- The error states (an invalid quantity, a connection without `sales:write`, a cancelled call).
- Claude Desktop and claude.ai separately.

## Reflection

- **Learned:** How a tool gets a screen with MCP Apps: the tool names its ui:// resource in _meta.ui.resourceUri, the host renders a self-contained React bundle in a sandboxed frame, and the same widget works in Claude and ChatGPT with no client-specific code. A button in the widget calls a tool back through the host as the signed-in user, and the server still checks the company and scope on every call.
- **Hard, and how I got past it:** Setting up step 9's resources again: freeing Neon branches without deleting one that had a child branch, keeping each connection string in the right file with verify-full, and a sign-up that showed "Failed to fetch" on a slow connection. I checked each branch's icon and parent before deleting, let Claude compare host names before running scripts, and confirmed the account with a read-only tool.
- **Next on my own:** Composing screens from approved parts (step 19), and testing each widget in a test host with sample results and every error state before trying it in the clients.