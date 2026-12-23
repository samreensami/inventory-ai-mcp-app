import type { McpServer } from "@modelcontextprotocol/server";
import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { hasScope, requireTenant } from "../tenant/context";
import { forTenant } from "../db/tenant";
import { MAX_CHOICES, orderChoices } from "../sales/order-form";
import { fitsBudget } from "../widgets/payload";
import { ORDER_FORM } from "../widgets/resources";
import { readFailure, toolError } from "./errors";
import { DATA_NOTICE, asData, dataNotice, plainLine } from "./text";

// prepare_order opens the OrderForm widget. It only READS: the company's
// customers and products to pick from, plus the draft the model filled in
// from the conversation. Nothing is saved here. The user checks the form and
// clicks Place order, and the widget then calls create_order through the host,
// with the user's own token, so that write is checked like any other.

const draftItemSchema = z.strictObject({
  product: plainLine(200).describe("A product the user named, as they said it."),
  quantity: z.number().int().min(1).max(10_000).describe("How many units, 1 to 10,000."),
});

const inputSchema = z.strictObject({
  customer: plainLine(200)
    .optional()
    .describe("The customer the user named, if any: their name or email. The user can change it in the form."),
  order_date: z.iso.date().optional().describe("The order's date, YYYY-MM-DD, if the user gave one. Leave it out for today."),
  items: z
    .array(draftItemSchema)
    .max(50)
    .optional()
    .describe("Products and quantities the user named so far, to fill in the form. Leave it out to start empty."),
});

const outputSchema = z.object({
  customers: z.array(z.object({ name: z.string(), email: z.string() })),
  products: z.array(z.object({ name: z.string(), list_price: z.number() })),
  truncated: z.object({ customers: z.boolean(), products: z.boolean() }),
  draft: z.object({
    customer: z.string().nullable(),
    order_date: z.string().nullable(),
    items: z.array(draftItemSchema),
  }),
  can_create: z.boolean(),
  data_notice: dataNotice,
});

/** Registers the prepare_order tool on one request's server. */
export function registerPrepareOrder(server: McpServer): void {
  registerAppTool(
    server,
    "prepare_order",
    {
      title: "Open the order form",
      description:
        "Open a form for the user to enter a new sales order for their company, prefilled with any customer, date, products and " +
        "quantities they have mentioned. Use it whenever the user wants to create, enter, place, draft or record an order, " +
        "unless they have already confirmed every detail in the chat (\"new order for Gamma Mart\", \"I need to put in an " +
        "order\", \"order 3 tea and 2 rice for Alpha\"). It saves nothing: the user checks the form and clicks Place order, which " +
        "calls create_order. You also get the company's customers and products as text, to help with names. To look at existing " +
        "orders, use list_orders.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: { ui: { resourceUri: ORDER_FORM.uri } },
    },
    async ({ customer, order_date, items }, ctx) => {
      const tenant = requireTenant(ctx);

      let choices;
      try {
        choices = await forTenant(tenant, (db) => orderChoices(db));
      } catch (error) {
        return readFailure(error, "load the customers and products for the order form");
      }

      // The form places the order with create_order, which needs this scope.
      const canCreate = hasScope(tenant, "sales:write");
      const result = {
        ...choices,
        draft: { customer: customer ?? null, order_date: order_date ?? null, items: items ?? [] },
        can_create: canCreate,
        data_notice: DATA_NOTICE,
      };
      if (!fitsBudget(result)) {
        return toolError("The customer and product lists are too large to send. Ask the user to name the customer and products, then use create_order.");
      }

      if (choices.customers.length === 0 || choices.products.length === 0) {
        return {
          content: [
            {
              type: "text",
              text:
                "The order form can't be used yet: this company has " +
                `${choices.customers.length} customer(s) and ${choices.products.length} product(s), and an order needs at least one of each.`,
            },
          ],
          structuredContent: result,
        };
      }

      const more = (cut: boolean) => (cut ? ` (the first ${MAX_CHOICES}, A to Z)` : "");
      const draftLines = [
        customer ? `Customer: ${customer}` : "Customer: not chosen yet",
        order_date ? `Date: ${order_date}` : "Date: today",
        ...(items ?? []).map((item) => `- ${item.product} x ${item.quantity}`),
      ];
      const text = [
        "Opened an order form for the user to check and complete. Nothing has been saved: the order is placed only when " +
          "the user clicks Place order, or when you call create_order after the user confirms every detail.",
        canCreate ? "" : "This connection can't create orders yet (no sales:write permission), so the form can only be viewed. Once the user has confirmed every detail, call create_order: the app then asks them for that permission.",
        "The draft so far, and the names to choose from:",
        asData([
          ...draftLines,
          `Customers${more(choices.truncated.customers)}: ${choices.customers.map((c) => `${c.name} <${c.email}>`).join("; ")}`,
          `Products${more(choices.truncated.products)}: ${choices.products.map((p) => `${p.name} (${p.list_price})`).join("; ")}`,
        ]),
      ].filter((line) => line !== "");
      return { content: [{ type: "text", text: text.join("\n") }], structuredContent: result };
    },
  );
}
