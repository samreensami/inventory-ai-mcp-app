# Which view each call opens

In clients that show MCP Apps, some Stockroom tools open an interactive view
next to the reply. In clients that don't, the same tool returns a complete text
summary. Write the review so it reads well either way.

| Tool | View in clients with apps | What the user can do there |
| --- | --- | --- |
| `get_sales_summary` | Sales chart | Switch between month, product and customer |
| `list_orders` | Orders table | Scroll, and load more orders with Show more |
| `prepare_order` | Order form | Not part of a review: only when the user wants to enter an order |

## Choosing views for a review

- **The month trend chart (step a) is the main view.** Mention that the user
  can switch it to products or customers, rather than describing every bar.
- **The product and customer summaries (steps b and c) open the chart again.**
  Refer to them in one line each; the narrative carries the names and shares.
- **The orders table (step d) is optional for the reader.** Use its `matching`
  totals in your numbers, and offer to page further instead of listing rows.
- **No view for `answer_business_question`.** Its rows come back as text, so
  quote only the few that support a recommendation.

## When a client shows no views

Give the three numbers, the top three products and customers with their
revenue, and the recommendations as a short list. Still don't paste whole
result tables: offer them if the user asks.
