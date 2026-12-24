import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { hasScope, requireTenant } from "../tenant/context";
import { listCompanyMembers } from "../auth/memberships";
import { RETRY_READ, forbidden, missingScope, outage } from "./errors";
import { DATA_NOTICE, asData, dataNotice } from "./text";

// No input at all: the company comes from the verified token, never from the
// model. There is nothing to type that could point at another company.
const inputSchema = z.strictObject({});

const memberSchema = z.object({
  userId: z.string(),
  name: z.string(),
  email: z.string(),
  role: z.enum(["admin", "member"]),
  joinedAt: z.string(),
});

const outputSchema = z.object({ members: z.array(memberSchema), data_notice: dataNotice });

/** Registers the admin-only list_company_members tool on one request's server. */
export function registerListCompanyMembers(server: McpServer): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members (admins only)",
      scopeChallenge: needsScope("company:admin"),
      description:
        "List the people in the signed-in user's company, with each person's role (admin or member) and when they joined. " +
        "Only company admins may use it; for anyone else it returns a 403 error, so don't retry it for members.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (_args, ctx) => {
      const tenant = requireTenant(ctx);
      // Two separate checks. The ROLE (fresh from D1 on this request) says
      // what this person may do; the SCOPE says what they let this app do.
      if (tenant.role !== "admin") {
        return forbidden(
          "only company admins can list members. You are a member of this company, not an admin. " +
            "Ask an admin of your company if you need the member list.",
        );
      }
      if (!hasScope(tenant, "company:admin")) return missingScope("company:admin", "list company members");

      let members;
      try {
        members = await listCompanyMembers(env.AUTH_DB, tenant.orgId);
      } catch {
        return outage("auth_database", `Could not list the company's members because the sign-in database did not respond. ${RETRY_READ}`);
      }

      const lines = members.map((m) => `- ${m.name} <${m.email}> · ${m.role} · joined ${m.joinedAt.slice(0, 10)}`);
      return {
        content: [{ type: "text", text: `${members.length} member(s). Each person chose their own name:\n${asData(lines)}` }],
        structuredContent: { members, data_notice: DATA_NOTICE },
      };
    },
  );
}
