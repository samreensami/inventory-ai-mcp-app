import { checkWriteLimit, ownerOf, userStateFor } from "../state/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { CONFIRM_NOTE, confirm, confirmationToken } from "../confirm/confirm";
import { MemberError, findRemovable, removeMember } from "../company/members";
import { hasScope, requireTenant } from "../tenant/context";
import { RETRY_READ, forbidden, missingScope, outage, toolError } from "./errors";

// Who to remove. WHICH company is decided by the tenant context.
const inputSchema = z.strictObject({
  email: z.email().max(254).describe("The email address of the member to remove from the company."),
  confirmation_token: confirmationToken,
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
        "company admins may use it; for anyone else it returns a 403 error. It can only be undone by inviting them again." +
        CONFIRM_NOTE,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirmation_token }, ctx) => {
      const tenant = requireTenant(ctx);
      // Step 11: at most 20 write calls per user per minute (src/state/client.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return forbidden("only company admins can remove people. You are a member of this company, not an admin.");
      }
      if (!hasScope(tenant, "company:admin")) return missingScope("company:admin", "remove people");

      // Check first, so nobody is asked to confirm something that can't happen.
      let target;
      try {
        target = await findRemovable(tenant, email);
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        return outage("auth_database", `Nobody was removed: the sign-in database did not respond. ${RETRY_READ}`);
      }
      const answer = await confirm(ctx, {
        tool: "remove_member",
        args: { email },
        phrase: target.email,
        summary:
          `Remove ${target.email} (${target.role}) from your company? They lose access at once, in every app they connected, ` +
          "and their event alerts here stop. To undo it, you have to invite them again.",
      }, confirmation_token);
      if (answer) return answer;

      let removed;
      try {
        removed = await removeMember(tenant, email);
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        // A delete that may or may not have happened: say so, don't guess.
        return outage(
          "auth_database",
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
