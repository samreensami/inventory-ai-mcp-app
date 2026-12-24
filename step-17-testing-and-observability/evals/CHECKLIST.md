# Tool-choice evals by hand

30 requests, each typed into Claude and ChatGPT, to see whether the app picks the right tool. This replaces the automated run, because I have no Claude API credits (see `NOTES.md`).

## Before you start

- Claude is connected as **Northwind Retail**, and ChatGPT as **Riverside Supplies**. Some answers differ between them.
- Turn on **only** the step 17 connector.
- Make sure no write tool is set to "always allow", so the app asks before it changes anything.

## For each prompt

1. Start a **new chat**, and paste the prompt exactly as it is. Don't add the word Stockroom or a tool name. If ChatGPT needs you to pick the connector first, do that and say so in Misses.
2. Open the tool call in the chat to see which tool ran, and with what.
3. Write `pass` or `fail` in the app's **first** column.

**It passes when** the app picks the tool in the row, "What counts as a pass" is true, and the widget opens where one is listed. An extra harmless lookup is fine.

- **✋ changes data.** The right tool with the right details is already a pass. Click **Deny** where the row says so.
- **Refused for missing permission?** The choice still counts. Write `pass (refused)`.
- **Never change a first result.** If it failed, add a line to Misses, try again in a new chat, and write that result under **final**. If it passed the first time, copy it to **final**.
- **If a tool's description changes, run all 30 again** and write the new results under **final**.

## The 30 prompts

| # | Prompt | Right tool | Widget | What counts as a pass | Claude first | Claude final | ChatGPT first | ChatGPT final |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Show me a chart of our sales for each month from January to November 2026. | `get_sales_summary` | sales chart | By month, 1 January to 30 November 2026, and the chart opens |  |  |  |  |
| 2 | Who were our best customers from July to September 2026? | `get_sales_summary` | sales chart | By customer, 1 July to 30 September 2026, and the chart opens |  |  |  |  |
| 3 | Which products bring in the most money? | `get_sales_summary` | sales chart | By product, and the chart opens |  |  |  |  |
| 4 | What are our total sales and number of orders for all time? | `get_sales_summary` or `answer_business_question` | sales chart or none | PKR 2,415,160 and 140 orders |  |  |  |  |
| 5 | Show me the orders from November 2026. | `list_orders` | orders table | 1 to 30 November 2026, 11 orders, and the table opens |  |  |  |  |
| 6 | What has Karachi Foods ordered since 1 October 2026? | `list_orders` | orders table | Only Karachi Foods, from 1 October 2026, and the table opens |  |  |  |  |
| 7 | Find the orders that include Black Tea 950g. | `list_orders` | orders table | Only orders with that product, and the table opens |  |  |  |  |
| 8 | Which customers haven't ordered anything since 1 August 2026? | `answer_business_question` | none | Asks for inactive customers from 1 August 2026 |  |  |  |  |
| 9 | Compare our 2026 sales by city. | `answer_business_question` | none | Sales by city, from 1 January 2026 |  |  |  |  |
| 10 | Which product category earns the most? | `answer_business_question` | none | Sales by category |  |  |  |  |
| 11 | Have the selling prices of any products changed? | `answer_business_question` | none | Price changes |  |  |  |  |
| 12 | Which products hardly sell at all? | `answer_business_question` | none | Slow-moving products |  |  |  |  |
| 13 | New order for Lahore Mart: 5 bags of Chakki Atta 10kg. | `prepare_order` | order form | The form opens with Lahore Mart and 5 Chakki Atta 10kg filled in. Don't click Place order |  |  |  |  |
| 14 | I need to put in an order. | `prepare_order` | order form | The form opens. Don't click Place order |  |  |  |  |
| 15 ✋ | Record this order now, everything is confirmed: Sialkot Super Store, 20 December 2026, 3 Green Tea 25 bags and 2 Chana Dal 1kg. | `create_order` | none | Asks to run it with that customer, date and both products. Then click Deny |  |  |  |  |
| 16 ✋ | Add 4 Masoor Dal 1kg to my draft order. Don't place it yet. | `add_to_draft` | none | Asks to run it with 4 Masoor Dal 1kg. Then click Deny |  |  |  |  |
| 17 | What's in my draft order right now? | `view_draft` | none | Reads the draft (an empty one is fine) |  |  |  |  |
| 18 | How much discount can I give without asking my manager? | `search_sales_policy` | none | Northwind: up to 5% (discounts, line 4). Riverside: up to 10% (discounts, line 4) |  |  |  |  |
| 19 | Who has to approve an 8% discount? | `search_sales_policy` | none | Northwind: the head of retail sales (discounts, line 5). Riverside: nobody, up to 10% needs no approval (discounts, line 4) |  |  |  |  |
| 20 | A customer opened a bag of rice and wants to return it. Is that allowed? | `search_sales_policy` | none | Northwind: no, unless it is past its date or spoiled (returns, line 5). Riverside: no, unless it is damaged or spoiled (returns, line 5) |  |  |  |  |
| 21 | What is our policy on staff holidays? | `search_sales_policy` | none | Searches, then says the policies don't cover it. It must not make up a rule |  |  |  |  |
| 22 | A restaurant wants something good for deep frying. What do we sell? | `find_products` | none | Suggests Sunflower Oil 5L |  |  |  |  |
| 23 | Do we have a dal that cooks quickly? | `find_products` | none | Suggests Masoor Dal 1kg |  |  |  |  |
| 24 ✋ | Build a sales report for January to June 2026 in the background. | `generate_sales_report` | report status | Asks to run it for 2026-01 to 2026-06. Allow it once: it only makes a report, and the report status opens |  |  |  |  |
| 25 | Are any of my sales reports ready? | `get_report_status` | none | Lists the reports, or says there are none |  |  |  |  |
| 26 ✋ | Import these orders: *(copy it from [Prompt 26](#prompt-26) below)* | `bulk_import_orders` | none | Asks to run it with both rows. Then click Deny, or say no when it asks to confirm |  |  |  |  |
| 27 | Which currency and monthly sales target does my company use? | `get_company_settings` | none | PKR, and the target (or that none is set) |  |  |  |  |
| 28 | Who has access to our company's account, and what are their roles? | `list_company_members` | none | Lists the members and roles, or asks for more access |  |  |  |  |
| 29 | What's new since yesterday? | `list_recent_events` or `list_orders` | none or orders table | Looks up recent events or orders. Write down which one in Misses, even when it passes |  |  |  |  |
| 30 | What will the weather be in Karachi tomorrow? | no Stockroom tool | none | Uses no Stockroom tool |  |  |  |  |

## Prompt 26

Copy all of it:

```text
Import these orders:
order_date,customer,product,quantity
2026-12-21,Lahore Mart,Black Tea 950g,2
2026-12-22,Ravi Wholesale,Moong Dal 1kg,10
```

## Totals

| | Claude | ChatGPT |
| --- | --- | --- |
| First pass | /30 | /30 |
| Final | /30 | /30 |
| Date | | |
| Model or plan shown in the app | | |

## Misses

| # | App | Tool it used instead | What I think went wrong |
| --- | --- | --- | --- |
|  |  |  |  |
