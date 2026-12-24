import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listMyCompanies } from "../company/members";
import { requireTenant } from "../tenant/context";
import { RETRY_READ, outage } from "./errors";
import { DATA_NOTICE, asData, dataNotice } from "./text";

const inputSchema = z.strictObject({});
const outputSchema = z.object({
  companies: z.array(z.object({ name: z.string(), role: z.enum(["admin", "member"]), current: z.boolean() })),
  data_notice: dataNotice,
});

// The same words everywhere: there is no tool that switches companies (TENANCY.md section 8).
const HOW_TO_SWITCH =
  "This connection works for one company only, chosen when it was connected. To work in another company, " +
  "disconnect and reconnect the Stockroom server in the app's connector settings, sign in, and pick that company. " +
  "No tool can switch it.";

/** Registers list_my_companies on one request's server. */
export function registerListMyCompanies(server: McpServer): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List the companies the signed-in user belongs to, with their role in each, and say which one this connection is " +
        "for. Every other tool works only on that one company. To work in another company the user must reconnect the " +
        "server and pick it; no tool switches companies, so don't try.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (_args, ctx) => {
      const tenant = requireTenant(ctx);
      let companies;
      try {
        companies = await listMyCompanies(tenant);
      } catch {
        return outage("auth_database", `Could not list your companies because the sign-in database did not respond. ${RETRY_READ}`);
      }
      const lines = companies.map((c) => `- ${c.name} (${c.role})${c.current ? " ← this connection" : ""}`);
      return {
        content: [{ type: "text", text: `You belong to ${companies.length} company(ies):\n${asData(lines)}\n\n${HOW_TO_SWITCH}` }],
        structuredContent: { companies, data_notice: DATA_NOTICE },
      };
    },
  );
}
