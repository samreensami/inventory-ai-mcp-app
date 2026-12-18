import { exports } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/names";
import { toolError } from "../tools/errors";
import { type Owner, WRITE_LIMIT } from "./user-state";

// The only way the rest of the server reaches a UserState object. The name
// comes from the tenant context (the verified token), through
// tenantObjectName(): org:<orgId>:user:<userId>. No tool input is ever part
// of it, so a user can't name, and so can't reach, anyone else's object, and
// the same user ID in two companies gets two separate objects.

export function ownerOf(tenant: Pick<TenantContext, "orgId" | "userId">): Owner {
  return { orgId: tenant.orgId, userId: tenant.userId };
}

/** The signed-in user's own UserState object, in their current company. */
export function userStateFor(tenant: Pick<TenantContext, "orgId" | "userId">) {
  // `exports` is this Worker's own exports: the UserState class is declared in
  // cloudflare.config.ts with exports.durableObject({ storage: "sqlite" }),
  // and the Cloudflare CLI gives the Worker its namespace through ctx.exports.
  return exports.UserState.getByName(tenantObjectName(tenant));
}

type ToolError = ReturnType<typeof toolError>;

/**
 * Instruction 5: call at the start of every write tool. Returns null when the
 * call may go ahead, or a recoverable error that says exactly when to retry.
 */
export async function checkWriteLimit(tenant: Pick<TenantContext, "orgId" | "userId">): Promise<ToolError | null> {
  let slot;
  try {
    slot = await userStateFor(tenant).takeWriteSlot(ownerOf(tenant));
  } catch {
    // Fail closed: without the counter we can't tell whether the limit is reached.
    return toolError("Nothing was changed: the rate-limit check did not respond. Try the same call again in a few seconds.");
  }
  if (slot.allowed) return null;
  return toolError(
    `Rate limit reached: at most ${WRITE_LIMIT} changes per user per minute. Nothing was changed. ` +
      `Try this same call again in ${slot.retryAfterSeconds} second${slot.retryAfterSeconds === 1 ? "" : "s"}.`,
  );
}
