import { checkWriteLimit } from "../state/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { CONFIRM_NOTE, confirm, confirmationToken, quote } from "../confirm/confirm";
import { LIMITS, getPlaybook, playbookSchema, productTermSchema, salesTargetSchema, signoffStepSchema, updatePlaybook } from "../company/playbook";
import { hasScope, requireTenant } from "../tenant/context";
import { RETRY_READ, forbidden, missingScope, outage } from "./errors";
import { DATA_NOTICE, NO_HIDDEN_TEXT, dataNotice, hasHiddenText } from "./text";

// Only the playbook's own lists: which company is decided by the tenant
// context. Each list given replaces the stored one; at least one is required.
const inputSchema = z
  .strictObject({
    sales_targets: z
      .array(salesTargetSchema)
      .max(LIMITS.salesTargets)
      .optional()
      .describe(`The company's sales targets, at most ${LIMITS.salesTargets}. Replaces all current targets; [] removes them.`),
    product_terms: z
      .array(productTermSchema)
      .max(LIMITS.productTerms)
      .optional()
      .describe(`Terms for particular products, at most ${LIMITS.productTerms}. Replaces all current terms; [] removes them.`),
    signoff_steps: z
      .array(signoffStepSchema)
      .max(LIMITS.signoffSteps)
      .optional()
      .describe(
        `The steps an order goes through before it is placed, in order, at most ${LIMITS.signoffSteps}, each one line of ` +
          "up to 200 characters. Replaces all current steps; [] removes them.",
      ),
    confirmation_token: confirmationToken,
  })
  // Here and not in playbookSchema, which also reads rows saved before this rule.
  .refine(({ product_terms = [], signoff_steps = [] }) => ![...product_terms.flatMap((t) => [t.product, t.terms]), ...signoff_steps].some(hasHiddenText), {
    message: NO_HIDDEN_TEXT,
  })
  .refine((v) => v.sales_targets !== undefined || v.product_terms !== undefined || v.signoff_steps !== undefined, {
    message: "Give at least one of sales_targets, product_terms or signoff_steps.",
  });

const outputSchema = z.object({ playbook: playbookSchema, updated_at: z.string(), data_notice: dataNotice });

/** Registers the admin-only update_company_playbook tool on one request's server. */
export function registerUpdateCompanyPlaybook(server: McpServer): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update the company playbook (admins only)",
      scopeChallenge: needsScope("company:admin"),
      description:
        "Set the signed-in user's company's playbook: its sales targets, its terms for particular products, and the sign-off " +
        "steps an order goes through. Each list you give replaces the current one; lists you leave out stay as they are. " +
        "The playbook is stored as plain data and shown to the company's members through the company-playbook skill. " +
        "Text must be one line, without backticks. Only company admins may use it; for anyone else it returns a 403 error, " +
        "so don't retry it for members." +
        CONFIRM_NOTE,
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        // It replaces the old lists, which aren't kept.
        destructiveHint: true,
        // The same call twice leaves the same playbook.
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ confirmation_token, ...changes }, ctx) => {
      const tenant = requireTenant(ctx);
      // Step 11: at most 20 write calls per user per minute (src/state/client.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      // The ROLE (fresh from D1 on this request) says what this person may do;
      // the SCOPE says what they let this app do.
      if (tenant.role !== "admin") {
        return forbidden(
          "only company admins can change the company playbook. You are a member of this company, not an admin. " +
            "Ask an admin of your company to change it.",
        );
      }
      if (!hasScope(tenant, "company:admin")) return missingScope("company:admin", "change the company playbook");

      let current;
      try {
        ({ playbook: current } = await getPlaybook(tenant));
      } catch {
        return outage("database", `The playbook was not changed because the database did not respond. ${RETRY_READ}`);
      }
      // Every new line is shown: this text will steer every member's assistant.
      const list = (title: string, before: number, items: string[] | undefined) =>
        items === undefined ? [] : [`${title}: ${before} now, ${items.length} after.`, ...items.map((item) => `- ${item}`)];
      const lines = [
        ...list("Sales targets", current.sales_targets.length, changes.sales_targets?.map((t) => `${t.metric} per ${t.period}: ${t.amount}`)),
        ...list("Product terms", current.product_terms.length, changes.product_terms?.map((t) => `${quote(t.product, 200)}: ${quote(t.terms, 500)}`)),
        ...list("Sign-off steps", current.signoff_steps.length, changes.signoff_steps?.map((step) => quote(step, 200))),
      ];
      const answer = await confirm(ctx, {
        tool: "update_company_playbook",
        args: changes,
        phrase: "REPLACE",
        summary: `Replace these parts of your company's playbook? Every member's assistant follows it, and the old lists aren't kept.\n${lines.join("\n")}`,
      }, confirmation_token);
      if (answer) return answer;

      let saved;
      try {
        saved = await updatePlaybook(tenant, changes);
      } catch {
        // The change is one transaction: if it failed, nothing changed.
        return outage("database", `The playbook was not changed because the database did not respond. ${RETRY_READ}`);
      }
      const { playbook } = saved;
      return {
        content: [
          {
            type: "text",
            text:
              `Saved the company playbook: ${playbook.sales_targets.length} sales targets, ${playbook.product_terms.length} ` +
              `product terms and ${playbook.signoff_steps.length} sign-off steps. Members see it in the company-playbook ` +
              "skill; clients that already approved that skill will ask to approve the new version.",
          },
        ],
        structuredContent: { playbook, updated_at: saved.updatedAt ?? "", data_notice: DATA_NOTICE },
      };
    },
  );
}
