import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { requireTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { listOrders } from "../sales/orders";
import { readFailure, toolError } from "./errors";
import { DATA_NOTICE, asData, dataNotice, plainLine } from "./text";
import { fitsBudget } from "../widgets/payload";
import { ORDERS_TABLE } from "../widgets/resources";

const DEFAULT_PAGE = 20;

const inputSchema = z.strictObject({
  from: z.iso.date().optional().describe("First order date to include, as YYYY-MM-DD."),
  to: z.iso.date().optional().describe("Last order date to include, as YYYY-MM-DD."),
  customer: plainLine(200)
    .optional()
    .describe("Only this customer's orders: the customer's exact name or email (case doesn't matter)."),
  product: plainLine(200)
    .optional()
    .describe("Only orders that include this product: its exact name (case doesn't matter)."),
  page_size: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe(`Orders per page, 1 to 50. Default ${DEFAULT_PAGE}.`),
  cursor: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9_-]+$/, "Pass next_cursor exactly as the previous page returned it.")
    .optional()
    .describe("next_cursor from the previous page, with the same filters. Leave it out for the first page."),
});

const orderSchema = z.object({
  order_id: z.string(),
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  lines: z.number().int(),
  total: z.number(),
});

const outputSchema = z.object({
  orders: z.array(orderSchema),
  next_cursor: z.string().nullable(),
  matching: z.object({ orders: z.number().int(), revenue: z.number() }),
  data_notice: dataNotice,
});

/**
 * Registers the list_orders tool on one request's server.
 *
 * registerAppTool is registerTool plus the MCP Apps link: _meta.ui.resourceUri
 * names the OrdersTable widget, which hosts that support MCP Apps render with
 * this result. The text summary below stays complete, because a host without
 * MCP Apps shows only that, and the model always reads it.
 */
export function registerListOrders(server: McpServer): void {
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show the user's company's individual sales orders: who bought, when, and the total of each. Use it when the user wants " +
        "to see, list, find or look up orders (\"show me last week's orders\", \"what has Alpha Traders ordered?\", \"find the " +
        "orders with tea\"), filtered by date range, customer or product. Newest first, one page at a time, with how many match " +
        "in all and their revenue. In clients that show apps it opens as an orders table the user can scroll and extend with " +
        "Show more, so reply with a short summary instead of repeating every row; page further with next_cursor (same filters) " +
        "only when the user asks for more. For totals, trends or rankings, or anything to chart, use get_sales_summary; to " +
        "enter a new order, use prepare_order.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: ORDERS_TABLE.uri } },
    },
    async ({ from, to, customer, product, page_size, cursor }, ctx) => {
      const tenant = requireTenant(ctx);
      if (from && to && from > to) {
        return toolError(`"from" (${from}) is after "to" (${to}). Swap them and call again.`);
      }

      const pageSize = page_size ?? DEFAULT_PAGE;
      let page;
      try {
        page = await forTenant(tenant, (db) => listOrders(db, { from, to, customer, product }, pageSize, cursor));
      } catch (error) {
        return readFailure(error, "list orders");
      }

      // Pages are at most 50 orders, so this holds; if it ever didn't, a
      // smaller page is the fix, not a result the host would cut off.
      if (!fitsBudget(page)) {
        return toolError(`This page of orders is too large to send. Call again with a smaller page_size (it was ${pageSize}).`);
      }

      const shown = page.orders.length;
      const header =
        shown === 0
          ? "No orders match these filters."
          : `${shown} order(s) on this page, newest first; ${page.matching.orders} match in all, ` +
            `with revenue ${page.matching.revenue}.`;
      const lines = page.orders.map(
        (o) => `- ${o.order_no} · ${o.order_date} · ${o.customer} · ${o.lines} line(s) · total ${o.total}`,
      );
      const more = page.next_cursor
        ? "\nMore orders match: call list_orders again with this next_cursor and the same filters to see the next page."
        : shown > 0
          ? "\nThis is the last page."
          : "";
      return {
        content: [{ type: "text", text: (shown ? `${header}\n${asData(lines)}` : header) + more }],
        structuredContent: { ...page, data_notice: DATA_NOTICE },
      };
    },
  );
}
