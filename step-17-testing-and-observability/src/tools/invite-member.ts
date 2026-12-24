import { checkWriteLimit } from "../state/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { CONFIRM_NOTE, confirm, confirmationToken } from "../confirm/confirm";
import { MemberError, checkInvitable, inviteMember } from "../company/members";
import { hasScope, requireTenant } from "../tenant/context";
import { RETRY_READ, forbidden, missingScope, outage, toolError } from "./errors";

// Who to invite and as what. WHICH company is decided by the tenant context.
const inputSchema = z.strictObject({
  email: z.email().max(254).describe("The email address of the person to invite. They must sign in with exactly this address."),
  role: z.enum(["member", "admin"]).default("member").describe("member (the default) or admin."),
  confirmation_token: confirmationToken,
});

const outputSchema = z.object({
  email: z.string(),
  role: z.enum(["member", "admin"]),
  expires_at: z.string(),
  accept_url: z.string(),
  already_invited: z.boolean(),
});

/** Registers the admin-only invite_member tool on one request's server. */
export function registerInviteMember(server: McpServer): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member (admins only)",
      scopeChallenge: needsScope("company:admin"),
      description:
        "Invite someone to the signed-in user's company, as a member or an admin, and get a link for them. The server sends " +
        "NO email: give the link to the admin to pass on. The invited person opens it, signs in with exactly that email " +
        "address (which must be verified), and accepts. The link works for 7 days. Inviting the same address again with the " +
        "same role returns the same link. Only company admins may use it; for anyone else it returns a 403 error." +
        CONFIRM_NOTE,
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role, confirmation_token }, ctx) => {
      const tenant = requireTenant(ctx);
      // Step 11: at most 20 write calls per user per minute (src/state/client.ts).
      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (tenant.role !== "admin") {
        return forbidden("only company admins can invite people. You are a member of this company, not an admin.");
      }
      if (!hasScope(tenant, "company:admin")) return missingScope("company:admin", "invite people");

      try {
        await checkInvitable(tenant, email);
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        return outage("auth_database", `Nobody was invited: the sign-in database did not respond. ${RETRY_READ}`);
      }
      const answer = await confirm(ctx, {
        tool: "invite_member",
        args: { email, role },
        phrase: email,
        summary:
          `Invite ${email} to your company as ${role === "admin" ? "an ADMIN" : "a member"}? Once they accept, they can see all of your ` +
          `company's sales data${role === "admin" ? ", change its settings, and invite or remove people, including you" : ""}.`,
      }, confirmation_token);
      if (answer) return answer;

      let invitation;
      try {
        invitation = await inviteMember(tenant, email, role);
      } catch (error) {
        if (error instanceof MemberError) return toolError(error.message);
        return outage("auth_database", `Could not create the invitation because the sign-in database did not respond. ${RETRY_READ}`);
      }
      const acceptUrl = `${env.BETTER_AUTH_URL}/accept-invitation?id=${encodeURIComponent(invitation.id)}`;
      return {
        content: [
          {
            type: "text",
            text:
              `${invitation.existing ? "An invitation was already open" : "Invited"} ${invitation.email} as ${invitation.role}, ` +
              `until ${invitation.expiresAt.slice(0, 10)}. This server sends no email, so send them this link yourself: ${acceptUrl}\n` +
              "They must sign in with that exact address, and it must be verified.",
          },
        ],
        structuredContent: {
          email: invitation.email,
          role: invitation.role,
          expires_at: invitation.expiresAt,
          accept_url: acceptUrl,
          already_invited: invitation.existing,
        },
      };
    },
  );
}
