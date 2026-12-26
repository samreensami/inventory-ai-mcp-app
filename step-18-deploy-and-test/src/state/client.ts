import { exports } from "cloudflare:workers";
import type { TenantContext } from "../tenant/context";
import { tenantObjectName } from "../tenant/names";
import { logLine } from "../log";
import { outage, toolError } from "../tools/errors";
import { LIMITS, type LimitKind, type Owner, type Slot } from "./user-state";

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

type Person = Pick<TenantContext, "orgId" | "userId">;

/** One call against one of the person's limits. Null when the counter itself didn't answer. */
async function takeSlot(person: Person, kind: LimitKind): Promise<Slot | null> {
  try {
    return await userStateFor(person).takeSlot(ownerOf(person), kind);
  } catch {
    return null;
  }
}

/** What each limit counts, for the message the model reads. */
const COUNTS: Record<Exclude<LimitKind, "request">, string> = { write: "changes", ai: "searches" };

/**
 * Returns null when the call may go ahead, or a recoverable error that says
 * exactly when to retry. Every tool that changes something calls this first,
 * through checkWriteLimit(); the AI limit is applied in src/tools/guard.ts.
 */
export async function checkLimit(person: Person, kind: Exclude<LimitKind, "request">): Promise<ToolError | null> {
  const slot = await takeSlot(person, kind);
  // Fail closed: without the counter we can't tell whether the limit is reached.
  if (!slot) return outage("state", "Nothing was changed: the rate-limit check did not respond. Try the same call again in a few seconds.");
  if (slot.allowed) return null;
  return toolError(
    `Rate limit reached: at most ${LIMITS[kind]} ${COUNTS[kind]} per user per minute. Nothing was changed. ` +
      `Try this same call again in ${slot.retryAfterSeconds} second${slot.retryAfterSeconds === 1 ? "" : "s"}.`,
    "rate_limited",
  );
}

/** Step 11: call at the start of every write tool. */
export const checkWriteLimit = (person: Person): Promise<ToolError | null> => checkLimit(person, "write");

/**
 * Step 16: every request to /mcp counts, so a loop or a stolen token can't
 * read without end. Returns the seconds to wait, or null to go ahead.
 *
 * Fails OPEN, unlike the two above: a counter that is down should not take
 * every read down with it, and changes and AI calls are still refused.
 */
export async function requestLimitWait(person: Person): Promise<number | null> {
  const slot = await takeSlot(person, "request");
  if (!slot) logLine("warn", "request_limit_unavailable", { orgId: person.orgId, userId: person.userId });
  return slot && !slot.allowed ? slot.retryAfterSeconds : null;
}
