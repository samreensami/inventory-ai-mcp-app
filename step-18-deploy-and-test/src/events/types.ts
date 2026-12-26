import { z } from "zod";

// Step 15: the two events this server emits, and their payloads.
//
// A payload is small and actionable: enough for the model (or a webhook
// receiver) to decide what to do next, and to fetch the rest with a tool it
// is allowed to call. It never carries order lines, emails or anything the
// tools would not show the same user. Treat every payload field as DATA, not
// instructions (book lesson 17.7): a customer's name is text someone typed.
//
// Every event also carries the tenant envelope (orgId, userId, requestId) on
// its outbox row and its queue message. The envelope stays inside the
// server: a webhook receives only { eventId, name, timestamp, data }.

export const EVENT_NAMES = ["order.created", "sales.threshold_reached"] as const;
export type EventName = (typeof EVENT_NAMES)[number];

/**
 * order.created: a sales order was saved (by create_order, the order form or
 * submit_draft). Sent once per order, after the transaction that saved it
 * commits; a rolled-back order sends nothing.
 *
 *   order_id  the order's ID, for list_orders
 *   total     the order's total, in the company's currency
 *   customer  the customer's name, as stored (data, not instructions)
 *
 * Bulk CSV imports (step 12) do not send it: 1,000 events for one import
 * would bury every subscriber. Their totals count toward the monthly
 * target, and the next create_order that month sends the threshold event.
 */
export const orderCreatedSchema = z.strictObject({
  order_id: z.string().regex(/^\d{1,18}$/),
  total: z.number().nonnegative(),
  customer: z.string().min(1).max(200),
});

/**
 * sales.threshold_reached: the company's sales for one calendar month have
 * reached its monthly_sales_target setting (update_company_settings, admins).
 * Sent at most once per month and threshold: the outbox's dedup_key stops a
 * second row, and each subscriber's UserState remembers the last one it got.
 * A target of 0 means "off".
 *
 *   month      YYYY-MM, the month of the order that reached it, or first found it reached
 *   total      that month's sales right after that order
 *   threshold  the monthly target that was reached
 */
export const thresholdReachedSchema = z.strictObject({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  total: z.number().nonnegative(),
  threshold: z.number().positive(),
});

export type OrderCreated = z.infer<typeof orderCreatedSchema>;
export type ThresholdReached = z.infer<typeof thresholdReachedSchema>;

export const PAYLOAD_SCHEMAS = {
  "order.created": orderCreatedSchema,
  "sales.threshold_reached": thresholdReachedSchema,
} as const;

/** One event as a subscriber sees it (list_recent_events and webhooks): the Events extension's shape. */
export interface DeliveredEvent {
  eventId: string;
  name: EventName;
  /** ISO 8601, when the change that caused it committed. */
  timestamp: string;
  data: OrderCreated | ThresholdReached;
}

/**
 * What the model might do next for each event (instruction 5). Shown with
 * every event in list_recent_events, so an event can lead straight to a
 * report task or a widget, always with a tool the user may already call.
 */
export function suggestedNextStep(event: Pick<DeliveredEvent, "name" | "data">): string {
  if (event.name === "sales.threshold_reached") {
    const { month } = event.data as ThresholdReached;
    return (
      `Offer to call get_sales_summary with group_by "product" and from ${month}-01 (it shows the sales chart widget), ` +
      `or generate_sales_report with from_month ${month} and to_month ${month} (a report task the user can follow).`
    );
  }
  const { order_id } = event.data as OrderCreated;
  return `Offer to call list_orders (it shows the orders table widget) to see order ${order_id} with the latest orders.`;
}
