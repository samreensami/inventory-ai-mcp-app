import { checkWriteLimit } from "../state/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { CONFIRM_NOTE, confirm, confirmationToken } from "../confirm/confirm";
import { getSettings, settingsSchema, updateSettings } from "../company/settings";
import { hasScope, requireTenant } from "../tenant/context";
import { RETRY_READ, forbidden, missingScope, outage } from "./errors";

// Only the settings themselves: which company is decided by the tenant
// context. At least one must be given.
const inputSchema = z
  .strictObject({
    currency: z
      .string()
      .trim()
      .toUpperCase()
      .regex(/^[A-Z]{3}$/)
      .optional()
      .describe("The ISO 4217 code money is reported in, such as PKR, USD or AED."),
    fiscal_year_start_month: z
      .number()
      .int()
      .min(1)
      .max(12)
      .optional()
      .describe("The month the fiscal year starts: 1 = January ... 12 = December."),
    sales_threshold: z
      .number()
      .min(0)
      .max(1_000_000_000_000)
      .optional()
      .describe("An order total at or above this counts as a large sale, in the company's currency. 0 means none."),
    monthly_sales_target: z
      .number()
      .min(0)
      .max(999_999_999_999)
      .optional()
      .describe("The company's sales target for a calendar month, in its currency. Reaching it sends the sales.threshold_reached event. 0 means none."),
    confirmation_token: confirmationToken,
  })
  .refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.sales_threshold !== undefined || v.monthly_sales_target !== undefined, {
    message: "Give at least one setting to change.",
  });

const outputSchema = z.object({ settings: settingsSchema });

/** Registers the admin-only update_company_settings tool on one request's server. */
export function registerUpdateCompanySettings(server: McpServer): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings (admins only)",
      scopeChallenge: needsScope("company:admin"),
      description:
        "Change one or more of the signed-in user's company settings: currency, fiscal_year_start_month, sales_threshold (large orders) and monthly_sales_target. " +
        "Settings you leave out stay as they are. Only company admins may use it; for anyone else it returns a 403 error, " +
        "so don't retry it for members." +
        CONFIRM_NOTE,
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        // It replaces the old values, which aren't kept.
        destructiveHint: true,
        // The same call twice leaves the same settings.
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
          "only company admins can change company settings. You are a member of this company, not an admin. " +
            "Ask an admin of your company to change them.",
        );
      }
      if (!hasScope(tenant, "company:admin")) return missingScope("company:admin", "change company settings");

      let current;
      try {
        ({ settings: current } = await getSettings(tenant));
      } catch {
        return outage("database", `The settings were not changed because the database did not respond. ${RETRY_READ}`);
      }
      const lines = Object.entries(changes)
        .filter(([, value]) => value !== undefined)
        .map(([name, value]) => `- ${name}: ${current[name as keyof typeof current]} becomes ${value}`);
      const answer = await confirm(ctx, {
        tool: "update_company_settings",
        args: changes,
        phrase: "CHANGE",
        summary: `Change your company's settings, for everyone in it? The old values aren't kept.\n${lines.join("\n")}`,
      }, confirmation_token);
      if (answer) return answer;

      let settings;
      try {
        settings = await updateSettings(tenant, changes);
      } catch {
        // The change is one transaction: if it failed, nothing changed.
        return outage("database", `The settings were not changed because the database did not respond. ${RETRY_READ}`);
      }
      return {
        content: [
          {
            type: "text",
            text:
              `Saved. Currency: ${settings.currency}, fiscal year starts in month ${settings.fiscal_year_start_month}, ` +
              `sales threshold: ${settings.sales_threshold}, monthly sales target: ${settings.monthly_sales_target}.`,
          },
        ],
        structuredContent: { settings },
      };
    },
  );
}
