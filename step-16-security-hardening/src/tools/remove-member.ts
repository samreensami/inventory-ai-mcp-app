import { checkWriteLimit, ownerOf, userStateFor } from "../state/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { MemberError, removeMember } from "../company/members";
import { hasScope, requireTenant } from "../tenant/context";
import { forbidden, missingScope, toolError } from "./errors";

// Who to remove. WHICH company is decided by the tenant context.
const inputSchema = z.strictObject({
  email: z.email().max(254).describe("The email address of the member to remove from the company."),
});

const outputSchema = z.object({ email: z.string(), role: z.enum(["member", "admin"]) });

/** Registers the admin-only remove_member tool on one request's server. */
export function registerRemoveMember(server: McpServer): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member (admins only)",
      scopeChallenge: needsScope("company:admin"),
      description:
        "Remove a person from the signed-in user's company. They lose access on their very next request, in every app " +
        "they connected. Their account and their other companies are not touched. You can't remove yourself. Only " +
        "company admins may use it; for anyone else it returns a 403 error. Always confirm the exact email with the user " +
        "before calling it: it can only be undone by inviting them again.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email }, ctx) => {
      const tenant = requireTenant(ctx);
      // Step 11: at most 20 write calls per user per minute (src/state/client.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return forbidden("only company admins can remove people. You are a member of this company, not an admin.");
      }
      if (!hasScope(tenant, "company:admin")) return missingScope("company:admin", "remove people");

      let removed;
      try {
        removed = await removeMember(tenant, email);
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        // A delete that may or may not have happened: say so, don't guess.
        return toolError(
          "The sign-in database did not respond, so the person may or may not have been removed. " +
            "Call list_company_members to check before trying again.",
        );
      }
      // Step 15: end their event subscriptions in this company too (the Events
      // extension: revoked access ends subscriptions). Best effort: the event
      // consumer already skips anyone who is no longer a member.
      const gone = ownerOf({ orgId: tenant.orgId, userId: removed.userId });
      await userStateFor(gone).unsubscribeEvents(gone, null).catch(() => {});
      return {
        content: [{ type: "text", text: `Removed ${removed.email} (${removed.role}) from your company. Their next request will be refused.` }],
        structuredContent: { email: removed.email, role: removed.role },
      };
    },
  );
}
