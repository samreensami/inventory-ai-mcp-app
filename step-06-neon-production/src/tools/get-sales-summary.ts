import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireIdentity } from "../auth/identity";
import { forTenant } from "../db/tenant";
import { resultRowSchema } from "../sales/questions";
import { GROUP_BY, salesSummary } from "../sales/summary";
import { NO_DATA_HINT, readFailure, toolError } from "./errors";

const inputSchema = z.object({
  group_by: z
    .enum(GROUP_BY)
    .describe("month: revenue and orders per month, oldest first; product: products by revenue; customer: customers by revenue."),
  from: z.iso.date().optional().describe("First day to include, as YYYY-MM-DD."),
  to: z.iso.date().optional().describe("Last day to include, as YYYY-MM-DD."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .optional()
    .describe("Most groups to return, 1 to 50. Default 12 months, or the top 10 products or customers."),
});

const outputSchema = z.object({
  group_by: z.enum(GROUP_BY),
  from: z.string().nullable(),
  to: z.string().nullable(),
  totals: z.object({ orders: z.number().int(), revenue: z.number(), average_order_value: z.number() }),
  rows: z.array(resultRowSchema),
  truncated: z.boolean(),
});

/** Registers the get_sales_summary tool on one request's server. */
export function registerGetSalesSummary(server: McpServer): void {
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Summarize the user's company's sales for a period: the total number of orders, revenue and average order value, " +
        "plus totals grouped by month, product or customer. Use it for questions like 'how did we do this quarter?' or " +
        "'which products sold best last month?'. For a month view over a long period, set from/to so the months you " +
        "need fit within the limit. To see individual orders, use list_orders.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ group_by, from, to, limit }, ctx) => {
      const identity = requireIdentity(ctx);
      if (from && to && from > to) {
        return toolError(`"from" (${from}) is after "to" (${to}). Swap them and call again.`);
      }

      let summary;
      try {
        summary = await forTenant(identity, (db) =>
          salesSummary(db, group_by, { from, to, limit: limit ?? (group_by === "month" ? 12 : 10) }),
        );
      } catch (error) {
        return readFailure(error, "summarize sales");
      }

      const period = from || to ? ` from ${from ?? "the first order"} to ${to ?? "the latest order"}` : "";
      if (summary.totals.orders === 0) {
        return {
          content: [{ type: "text", text: `No sales${period}. If this company has never had sales: ${NO_DATA_HINT}` }],
          structuredContent: { ...summary },
        };
      }
      const t = summary.totals;
      const header = `Sales${period}: ${t.orders} orders, revenue ${t.revenue}, average order ${t.average_order_value}.`;
      const columns = summary.rows[0] ? `By ${group_by} (${Object.keys(summary.rows[0]).join(" | ")}):` : "";
      const body = summary.rows.map((row) => `- ${Object.values(row).join(" | ")}`);
      const cut = summary.truncated ? `\nOnly the first ${summary.rows.length} ${group_by} groups are shown; raise limit or narrow the dates for more.` : "";
      return {
        content: [{ type: "text", text: [header, columns, ...body].join("\n") + cut }],
        structuredContent: { ...summary },
      };
    },
  );
}
