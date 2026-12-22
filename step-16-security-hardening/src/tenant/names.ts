import type { TenantContext } from "./context";

// Tenant-scoped names for everything OUTSIDE Postgres that holds or carries a
// company's data: KV keys (step 7), Durable Object names (step 11), and the
// envelope on queue messages, Workflow runs, tasks and events (steps 12 to 15).
// Every name starts with the company from the tenant context, so two
// companies can never share an entry. See TENANCY.md section 6.

/**
 * One part of a name. ":" is the separator, so a part that contains one could
 * forge another company's prefix (for example "x:org:other"). Whitespace and
 * control characters would make keys that look alike but differ.
 */
const SAFE_PART = /^[^:\s\p{Cc}]{1,200}$/u;

export class TenantNameError extends Error {}

function checkPart(part: string, what: string): string {
  if (!SAFE_PART.test(part)) {
    throw new TenantNameError(`${what} must be 1 to 200 characters with no ":", spaces or control characters.`);
  }
  return part;
}

/** A KV key for this company: org:<orgId>:<part>:<part>... e.g. tenantKey(ctx, "settings") */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  if (parts.length === 0) throw new TenantNameError("tenantKey needs at least one part after the company.");
  return ["org", checkPart(ctx.orgId, "The company ID"), ...parts.map((p) => checkPart(p, "A key part"))].join(":");
}

/** A Durable Object name for one person in one company: org:<orgId>:user:<userId> */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${checkPart(ctx.orgId, "The company ID")}:user:${checkPart(ctx.userId, "The user ID")}`;
}

/** A Durable Object name for state the whole company shares: org:<orgId> */
export function companyObjectName(ctx: Pick<TenantContext, "orgId">): string {
  return `org:${checkPart(ctx.orgId, "The company ID")}`;
}

/**
 * Carried by every queue message, Workflow run, task and event. The handler
 * that picks it up later re-checks that userId is still a member of orgId
 * (and their current role) before each consequential action, because they
 * may have been removed or demoted since the request that started the work.
 */
export interface TenantEnvelope {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
}

/** The only way to build an envelope: from the verified tenant context, never from input. */
export function envelopeFor(ctx: Pick<TenantContext, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return Object.freeze({
    orgId: checkPart(ctx.orgId, "The company ID"),
    userId: checkPart(ctx.userId, "The user ID"),
    requestId: checkPart(ctx.requestId, "The request ID"),
  });
}
