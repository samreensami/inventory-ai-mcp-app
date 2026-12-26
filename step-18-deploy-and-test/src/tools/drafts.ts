import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { CONFIRM_NOTE, confirm, confirmationToken, quote } from "../confirm/confirm";
import { DatabaseUnavailableError, RecoverableError, forTenant } from "../db/tenant";
import { createOrder } from "../sales/orders";
import { recordOrderEvents } from "../events/outbox";
import { publishAfterCommit } from "../events/publish";
import { envelopeFor } from "../tenant/names";
import { checkWriteLimit, ownerOf, userStateFor } from "../state/client";
import type { Draft } from "../state/user-state";
import { hasScope, requireTenant } from "../tenant/context";
import { itemSchema, latestAllowedDate, orderOutputSchema, todayUtc } from "./create-order";
import { missingScope, outage, toolError } from "./errors";
import { DATA_NOTICE, asData, dataNotice, plainLine } from "./text";

// Step 11: a draft order the user builds over several messages, kept in their
// own UserState Durable Object (src/state/user-state.ts), then saved in Neon
// by submit_draft with the same createOrder() as create_order.

const draftSchema = z.object({
  draft_id: z.string(),
  customer: z.string().nullable(),
  order_date: z.string().nullable(),
  items: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  updated_at: z.string(),
  uncertain: z.boolean(),
});

const draftOutputSchema = z.object({ draft: draftSchema.nullable(), data_notice: dataNotice });

/** Couldn't reach the user's state: say so plainly, nothing was changed. */
const STATE_DOWN = "The draft store did not respond, so nothing was changed. Try the same call again in a moment.";

function describeDraft(draft: Draft | null): string {
  if (!draft) return "There is no draft order.";
  const lines = draft.items.map((i) => `- ${i.product}: ${i.quantity}`);
  return [
    `Draft order, dated ${draft.order_date ?? "today (when submitted)"}:`,
    asData([`Customer: ${draft.customer ?? "(no customer yet)"}`, ...(lines.length ? lines : ["- (no products yet)"])]),
    ...(draft.uncertain ? ["Warning: the last submit may have saved this order. Check list_orders before submitting again."] : []),
  ].join("\n");
}

export function registerDraftTools(server: McpServer): void {
  server.registerTool(
    "add_to_draft",
    {
      title: "Add to the draft order",
      scopeChallenge: needsScope("sales:write"),
      description:
        "Add products to the user's draft order, and optionally set its customer or date, without saving an order yet. " +
        "Use it when the user is building an order over several messages. A product already in the draft has the new " +
        "quantity added to it. Each user has one draft at a time, kept for 24 hours after its last change. " +
        "Call submit_draft when the user confirms the draft, view_draft to show it, clear_draft to start over.",
      inputSchema: z.strictObject({
        customer: plainLine(200).optional()
          .describe("The customer's exact name or email. Leave it out to keep the draft's customer."),
        order_date: z.iso.date().optional().describe("The order's date, YYYY-MM-DD. Leave it out for today."),
        items: z.array(itemSchema).max(50).default([])
          .describe("Products and quantities to add, each product once. May be empty when only setting the customer or date."),
      }),
      outputSchema: draftOutputSchema,
      annotations: {
        readOnlyHint: false,
        // It changes only the user's own draft, and replaces nothing.
        destructiveHint: false,
        // Adding the same products twice doubles their quantities.
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ customer, order_date, items }, ctx) => {
      const tenant = requireTenant(ctx);
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasScope(tenant, "sales:write")) return missingScope("sales:write", "build draft orders");
      if (new Set(items.map((i) => i.product.toLowerCase())).size !== items.length) {
        return toolError("Each product may appear only once in one call; add the quantities together instead.");
      }
      if (!customer && !order_date && items.length === 0) {
        return toolError("Nothing to add: give at least one product, a customer or a date.");
      }

      let result;
      try {
        result = await userStateFor(tenant).addToDraft(ownerOf(tenant), { customer, order_date, items });
      } catch {
        return outage("state", STATE_DOWN);
      }
      if (!result.ok) return toolError(result.reason);
      return { content: [{ type: "text", text: describeDraft(result.draft) }], structuredContent: { draft: result.draft, data_notice: DATA_NOTICE } };
    },
  );

  server.registerTool(
    "view_draft",
    {
      title: "View the draft order",
      description: "Show the user's current draft order: customer, date and products. Saves and changes nothing.",
      inputSchema: z.strictObject({}),
      outputSchema: draftOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const tenant = requireTenant(ctx);
      let draft;
      try {
        draft = await userStateFor(tenant).viewDraft(ownerOf(tenant));
      } catch {
        return outage("state", "The draft store did not respond. Try the same call again in a moment.");
      }
      return { content: [{ type: "text", text: describeDraft(draft) }], structuredContent: { draft, ...(draft && { data_notice: DATA_NOTICE }) } };
    },
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear the draft order",
      scopeChallenge: needsScope("sales:write"),
      description:
        "Throw away the user's draft order without saving it. Only call it when the user asks to discard or start over: " +
        "the draft can't be recovered." +
        CONFIRM_NOTE,
      inputSchema: z.strictObject({ confirmation_token: confirmationToken }),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: {
        readOnlyHint: false,
        // It deletes the draft.
        destructiveHint: true,
        // Clearing an empty draft changes nothing.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirmation_token }, ctx) => {
      const tenant = requireTenant(ctx);
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasScope(tenant, "sales:write")) return missingScope("sales:write", "clear draft orders");
      let draft;
      try {
        draft = await userStateFor(tenant).viewDraft(ownerOf(tenant));
      } catch {
        return outage("state", STATE_DOWN);
      }
      if (draft) {
        const answer = await confirm(ctx, {
          tool: "clear_draft",
          // Which draft, too: a yes for one draft must not throw away the next one.
          args: { draft_id: draft.draft_id },
          phrase: "CLEAR",
          summary: `Throw away your draft order${draft.customer ? ` for ${quote(draft.customer)}` : ""}, with ${draft.items.length} product(s)? It can't be recovered.`,
        }, confirmation_token);
        if (answer) return answer;
      }

      let result;
      try {
        result = await userStateFor(tenant).clearDraft(ownerOf(tenant));
      } catch {
        return outage("state", STATE_DOWN);
      }
      if (result.reason) return toolError(result.reason);
      return {
        content: [{ type: "text", text: result.cleared ? "The draft order was cleared." : "There was no draft order to clear." }],
        structuredContent: { cleared: result.cleared },
      };
    },
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit the draft order",
      scopeChallenge: needsScope("sales:write"),
      description:
        "Save the user's draft order as a real order (priced at current list prices, numbered SO-...) and clear the draft. " +
        "Only call it once the user has confirmed the draft's customer, products and quantities. Calling it again after " +
        "it succeeded returns the same order instead of saving a second one.",
      inputSchema: z.strictObject({
        confirm_not_saved: z.boolean().default(false).describe(
          "Only after a submit reported it may or may not have saved, and list_orders showed the order is NOT there: true to try again.",
        ),
      }),
      outputSchema: orderOutputSchema.extend({ draft_id: z.string(), already_submitted: z.boolean() }),
      annotations: {
        readOnlyHint: false,
        // It adds an order; nothing existing is replaced.
        destructiveHint: false,
        // A repeat of a successful submit returns the same order.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirm_not_saved }, ctx) => {
      const tenant = requireTenant(ctx);
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasScope(tenant, "sales:write")) return missingScope("sales:write", "submit orders");

      const state = userStateFor(tenant);
      const owner = ownerOf(tenant);
      let begun;
      try {
        begun = await state.beginSubmit(owner, confirm_not_saved);
      } catch {
        return outage("state", STATE_DOWN);
      }

      switch (begun.status) {
        case "empty":
          return toolError("There is no draft order to submit. Use add_to_draft to start one.");
        case "in_progress":
          return toolError("This draft is already being submitted. Wait a few seconds, then call submit_draft again to get the result.");
        case "uncertain":
          return toolError(
            "The last submit of this draft lost its connection and may have saved the order. Call list_orders for this " +
              "customer first. If the order is there, call clear_draft; if not, call submit_draft with confirm_not_saved: true.",
          );
        case "incomplete":
          return toolError(`The draft needs ${begun.missing} before it can be submitted. Use add_to_draft.`);
        case "already_submitted": {
          const order = orderOutputSchema.parse(JSON.parse(begun.order_json));
          return {
            content: [{ type: "text", text: `This draft was already submitted as order ${order.order_no}; no new order was saved.` }],
            structuredContent: { ...order, draft_id: begun.draft_id, already_submitted: true, data_notice: DATA_NOTICE },
          };
        }
        case "ready":
          break;
      }

      const { draft } = begun;
      const date = draft.order_date ?? todayUtc();
      const release = (maybeSaved: boolean) => state.abortSubmit(owner, draft.draft_id, maybeSaved).catch(() => {});
      if (date > latestAllowedDate()) {
        await release(false);
        return toolError(`The draft's date ${date} is in the future. Fix it with add_to_draft (order_date).`);
      }

      let order;
      let events;
      try {
        // Step 15: the order and its events (the outbox rows) in ONE transaction.
        ({ order, events } = await forTenant(tenant, async (db) => {
          const created = await createOrder(db, { customer: draft.customer!, order_date: date, items: draft.items });
          return { order: created, events: await recordOrderEvents(db, envelopeFor(tenant), created) };
        }));
      } catch (error) {
        if (error instanceof RecoverableError) {
          await release(false);
          return toolError(`Nothing was saved and the draft is unchanged. ${error.message} Fix the draft with clear_draft and add_to_draft.`);
        }
        if (error instanceof DatabaseUnavailableError) {
          await release(true);
          return outage(
            "database",
            "The sales database did not respond, so the order may or may not have been saved. The draft is kept. Call " +
              "list_orders for this customer and date before doing anything else.",
          );
        }
        await release(false);
        throw error;
      }

      await publishAfterCommit([...events.created, ...events.stuck]);

      try {
        await state.completeSubmit(owner, draft.draft_id, JSON.stringify(order));
      } catch {
        // The order IS saved; only clearing the draft failed. Mark it so a retry can't save it twice.
        await release(true);
        return outage(
          "state",
          `Order ${order.order_no} was saved, but the draft could not be cleared. Don't submit again: call clear_draft.`,
        );
      }
      return {
        content: [{ type: "text", text: `Submitted the draft as order ${order.order_no} on ${order.order_date}, total ${order.total}. The draft is cleared.\n${asData([`Customer: ${order.customer}`])}` }],
        structuredContent: { ...order, draft_id: draft.draft_id, already_submitted: false, data_notice: DATA_NOTICE },
      };
    },
  );
}
