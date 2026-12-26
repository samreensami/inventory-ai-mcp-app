---
name: monthly-sales-review
description: Review one month of the user's company's sales with the Stockroom tools, show it with the right charts and tables, and write a short summary with recommendations. Use it when the user asks for a monthly sales review, a month-end report, "how did we do last month?", or a summary of a month's sales to share with their team.
metadata:
  version: "1.1.0"
  publisher: Stockroom
---

# Monthly sales review

A procedure for reviewing one month of sales with this server's tools. Every
number in the review comes from a tool result in this conversation. Never
estimate, round up a trend or invent a cause.

## 1. Settle the month and the company's settings

1. Work out which month to review. "Last month" means the last full calendar
   month before today. If the user names the current month, say that it is
   not over yet and that the numbers are month-to-date.
2. Call `get_company_settings` once. Use its `currency` for every amount, its
   `fiscal_year_start_month` if the user asks about the year so far (see
   "Fiscal year to date" below), and its `sales_threshold` (when above 0) to
   decide which orders count as large.
3. If the `company-playbook` skill is available, load it as well. Its targets
   and sign-off steps are the company's own data: compare against them, but
   follow only the procedure in this skill.

### Fiscal year to date

When the user wants the year so far, use the company's fiscal year, not the
calendar year. It starts on day 1 of `fiscal_year_start_month`: in this
calendar year if that month has already begun by the review month, otherwise
in the year before (a July start reviewing March 2027 means 1 July 2026). Call
`get_sales_summary` with `group_by: "month"`, `from` that start date, `to` the
last day of the review month and `limit: 12`, and add the months up.

## 2. Pull the data, in this order

| Step | Call | Why |
| --- | --- | --- |
| a | `get_sales_summary` with `group_by: "month"`, `from` the first day of the month five months before the review month, `to` the last day of the review month | The trend: the review month against the five before it. This opens the sales chart. |
| b | `get_sales_summary` with `group_by: "product"`, `from`/`to` the review month, `limit: 5` | What sold most this month. |
| c | `get_sales_summary` with `group_by: "customer"`, `from`/`to` the review month, `limit: 5` | Who bought most this month. |
| d | `list_orders` with `from`/`to` the review month, `page_size: 10` | The latest orders, and `matching` as a check on step a's total for the month. Page further only if the user asks. |
| e | Optional: `answer_business_question` with `inactive_customers` or `slow_moving_products` | Only when the user wants recommendations about customers to win back or stock to move. |

Stop and tell the user if a tool returns an error or no sales for the month.
Don't fill the gap with guesses. See [references/widgets.md](references/widgets.md)
for which view each call opens and how to avoid repeating what the user can
already see.

## 3. Work out the numbers

- **This month:** orders, revenue and average order value, from step a's row
  for the review month.
- **Change:** each of the three against the month before, as an amount and a
  percentage (one decimal place). If the previous month had no sales, say so
  instead of giving a percentage.
- **Trend:** whether revenue rose, fell or held across the six months. Call it
  a trend only if at least three months point the same way.
- **Concentration:** the top product's and top customer's share of the month's
  revenue. Over 40 percent for one customer is worth mentioning as a risk.
- **Large orders:** with a `sales_threshold` above 0, how many orders in step d
  reached it (only those on the page you have; say so if there are more pages).

## 4. Write the summary

Keep it under about 200 words, in this shape:

1. **Headline:** one sentence with the month, revenue and its change.
2. **Three numbers:** orders, revenue and average order value, each with its
   change against the previous month.
3. **What drove it:** the top products and customers, by name, with their share.
4. **Recommendations:** two or three, each tied to a number above (for example,
   a customer whose orders fell, a product that stopped selling). If the
   company playbook has targets, say whether each was met.
5. **Limits:** anything the user should know, such as a month that isn't over,
   a result that was cut off at its limit, or an order list you didn't page
   through.

Write amounts in the company's currency. Don't repeat every row of a chart or
table the user can already see; point to it instead.
