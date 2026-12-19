import { env } from "cloudflare:workers";
import { z } from "zod";
import { type Role, findRole } from "../auth/memberships";
import { DatabaseUnavailableError, findPlacement } from "../db/tenant";
import type { TenantContext } from "./context";
import type { TenantEnvelope } from "./names";

// Re-checking a tenant envelope before background work acts on it
// (TENANCY.md section 6, AGENTS.md "Authority at run time").
//
// A queue message, Workflow run, task or event can run minutes or days after
// the request that started it. By then the person may have been removed from
// the company or demoted, or the company may have moved database. So the
// handler never trusts what was true when the work began: right before each
// consequential action it calls recheckEnvelope, which reads the CURRENT
// membership, role and placement, exactly as /mcp does on every request.
// Steps 12 to 15 call it; step 7 builds and tests it.

const envelopeSchema = z.strictObject({
  orgId: z.string().min(1).max(200),
  userId: z.string().min(1).max(200),
  requestId: z.uuid(),
});

/** Why a re-check refused. Stable codes, so a handler can record them and tests can match them. */
export type EnvelopeRefusal =
  | "malformed envelope"
  | "membership revoked"
  | "role no longer allowed"
  | "company not set up"
  | "database unavailable";

export type EnvelopeCheck =
  | { ok: true; tenant: Omit<TenantContext, "scopes"> }
  | { ok: false; reason: EnvelopeRefusal; detail: string };

/**
 * Re-checks `envelope` against the databases, now. `allowedRoles` is who may
 * do the action about to happen (say, only "admin" for an approval).
 *
 * The result has no token scopes: background work holds no token, so what the
 * connection was allowed to do must be checked when the work is started.
 * A refusal is logged with the company and request, never with any data.
 */
export async function recheckEnvelope(
  envelope: unknown,
  allowedRoles: readonly Role[] = ["admin", "member"],
): Promise<EnvelopeCheck> {
  const parsed = envelopeSchema.safeParse(envelope);
  if (!parsed.success) return refuse(undefined, "malformed envelope", "The envelope isn't { orgId, userId, requestId }.");
  const { orgId, userId, requestId } = parsed.data;

  let role: Role | null;
  let placement;
  try {
    role = await findRole(env.AUTH_DB, userId, orgId);
    if (!role) return refuse(parsed.data, "membership revoked", "The user is no longer a member of this company.");
    if (!allowedRoles.includes(role)) {
      return refuse(parsed.data, "role no longer allowed", `The user's role is now ${role}; this action needs ${allowedRoles.join(" or ")}.`);
    }
    placement = await findPlacement(orgId, requestId);
  } catch (error) {
    // Unknown is not yes: if we can't check, we don't act. The work can retry.
    const detail = error instanceof DatabaseUnavailableError ? "The sales database did not respond." : "The sign-in database did not respond.";
    return refuse(parsed.data, "database unavailable", detail);
  }
  if (!placement) return refuse(parsed.data, "company not set up", "The company has no usable database placement.");

  return { ok: true, tenant: { orgId, userId, requestId, role, tier: placement.tier, databaseBinding: placement.databaseBinding } };
}

function refuse(envelope: TenantEnvelope | undefined, reason: EnvelopeRefusal, detail: string): EnvelopeCheck {
  const who = envelope ? `org:${envelope.orgId} request:${envelope.requestId}` : "org:- request:-";
  console.warn(`${who} envelope refused: ${reason}`);
  return { ok: false, reason, detail };
}
