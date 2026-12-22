import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getSettings, settingsSchema } from "../company/settings";
import { requireTenant } from "../tenant/context";
import { databaseError } from "./errors";

// No input: whose settings is decided by the tenant context, never by the model.
const inputSchema = z.strictObject({});
const outputSchema = z.object({ settings: settingsSchema });

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Registers get_company_settings on one request's server. */
export function registerGetCompanySettings(server: McpServer): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Read the signed-in user's company settings: the currency its money is reported in (ISO 4217 code), the month its " +
        "fiscal year starts (1 = January), its sales threshold (an order total at or above this counts as a large " +
        "sale; 0 means none), and its monthly sales target (reaching it sends the sales.threshold_reached event; 0 means none). Report every amount in this currency.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const tenant = requireTenant(ctx);
      let settings;
      try {
        ({ settings } = await getSettings(tenant));
      } catch {
        return databaseError("read the company settings");
      }
      const threshold = settings.sales_threshold > 0 ? `${settings.sales_threshold} ${settings.currency}` : "none";
      const target = settings.monthly_sales_target > 0 ? `${settings.monthly_sales_target} ${settings.currency}` : "none";
      return {
        content: [
          {
            type: "text",
            text:
              `Currency: ${settings.currency}. Fiscal year starts in ${MONTHS[settings.fiscal_year_start_month - 1]}. ` +
              `Sales threshold: ${threshold}. Monthly sales target: ${target}.`,
          },
        ],
        structuredContent: { settings },
      };
    },
  );
}
