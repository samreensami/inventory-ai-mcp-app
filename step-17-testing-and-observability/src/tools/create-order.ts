import { checkWriteLimit } from "../state/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { hasScope, requireTenant } from "../tenant/context";
import { DatabaseUnavailableError, RecoverableError, forTenant } from "../db/tenant";
import { createOrder } from "../sales/orders";
import { recordOrderEvents } from "../events/outbox";
import { publishAfterCommit } from "../events/publish";
import { envelopeFor } from "../tenant/names";
import { missingScope, outage, toolError } from "./errors";
import { DATA_NOTICE, asData, dataNotice, plainLine } from "./text";

/** Today in UTC, worked out in code rather than with current_date in SQL. */
export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** A day after today in UTC: a user east of UTC may already be in tomorrow. */
export function latestAllowedDate(): string {
  return new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export const itemSchema = z.strictObject({
  product: plainLine(200).describe("The product's exact name, as list_orders or get_sales_summary show it."),
  quantity: z.number().int().min(1).max(10_000).describe("How many units, 1 to 10,000."),
});

const inputSchema = z.strictObject({
  customer: plainLine(200)
    .describe("The customer's exact name or email. Use the email if two customers share a name."),
  order_date: z.iso
    .date()
    .optional()
    .describe("The order's date, YYYY-MM-DD. Leave it out for today. It can't be in the future."),
  items: z
    .array(itemSchema)
    .min(1)
    .max(50)
    .refine((items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length, {
      message: "Each product may appear only once; add the quantities together instead.",
    })
    .describe("The products and quantities, 1 to 50 lines, each product once."),
});

export const orderOutputSchema = z.object({
  order_id: z.string(),
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  lines: z.array(
    z.object({
      line_no: z.number().int(),
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.number(),
      amount: z.number(),
    }),
  ),
  total: z.number(),
  data_notice: dataNotice,
});

/** Registers the create_order tool on one request's server. */
export function registerCreateOrder(server: McpServer): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      scopeChallenge: needsScope("sales:write"),
      description:
        "Record a new sales order for one of the user's company's existing customers, with one or more existing products " +
        "and quantities. Each line is priced at the product's current list price, and the server gives the order its " +
        "number (SO-...). The order and all its lines are saved together or not at all. Only call it when the user has " +
        "asked to record an order and confirmed the customer, products and quantities in the chat: calling it twice records two " +
        "orders. When anything is missing or unconfirmed, or the user wants to fill it in themselves, use prepare_order to open " +
        "the order form instead. The form calls this tool itself when the user clicks Place order: don't call it again for " +
        "that order.",
      inputSchema,
      outputSchema: orderOutputSchema,
      annotations: {
        readOnlyHint: false,
        // It adds an order and changes nothing that already exists.
        destructiveHint: false,
        // A second identical call records a second order.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, order_date, items }, ctx) => {
      const tenant = requireTenant(ctx);
      // Step 11: at most 20 write calls per user per minute (src/state/client.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      // The scope says this app may write; every member of the company may
      // record orders, so there is no role check beyond membership.
      if (!hasScope(tenant, "sales:write")) return missingScope("sales:write", "create orders");

      const date = order_date ?? todayUtc();
      if (date > latestAllowedDate()) {
        return toolError(`The order date ${date} is in the future. Use today's date or an earlier one.`);
      }
      if (date < "2000-01-01") return toolError(`The order date ${date} is too far in the past. Check the year.`);

      let order;
      let events;
      try {
        // Step 15: the order and its events (the outbox rows) in ONE transaction.
        ({ order, events } = await forTenant(tenant, async (db) => {
          const created = await createOrder(db, { customer, order_date: date, items });
          return { order: created, events: await recordOrderEvents(db, envelopeFor(tenant), created) };
        }));
      } catch (error) {
        if (error instanceof RecoverableError) return toolError(`Nothing was saved. ${error.message}`);
        if (error instanceof DatabaseUnavailableError) {
          // A failure before COMMIT saved nothing; a lost connection during
          // COMMIT could have saved it. Don't let the model blindly retry.
          return outage(
            "database",
            "The sales database did not respond, so the order may not have been saved. Before trying again, " +
              "call list_orders for this customer and today's date to check whether it is there.",
          );
        }
        throw error;
      }

      // Committed: now queue the events (and any older ones still waiting).
      // Never throws, so the order's answer doesn't depend on the queue.
      await publishAfterCommit([...events.created, ...events.stuck]);

      const lines = order.lines.map((l) => `- ${l.product}: ${l.quantity} x ${l.unit_price} = ${l.amount}`);
      return {
        content: [
          {
            type: "text",
            text: `Created order ${order.order_no} on ${order.order_date}, total ${order.total}:\n${asData([`Customer: ${order.customer}`, ...lines])}`,
          },
        ],
        structuredContent: { ...order, data_notice: DATA_NOTICE },
      };
    },
  );
}
