import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";

// The tenant context: WHO is calling, for WHICH company, with what rights,
// on which tier. src/index.ts resolves it ONCE per request, before the MCP
// handler runs, and every tool, resource and prompt reads it through
// requireTenant(). See TENANCY.md section 4.
//
// Where each field comes from:
//   orgId     the verified token's org_id claim, chosen when the user connected
//   userId    the verified token's sub claim
//   role      the member table in D1, read fresh on THIS request
//   tier      resolveTier(orgId) below
//   requestId a new random ID per request, for logs and the tenant envelope
//   scopes    the verified token's scope claim
// Never from tool input: no tool takes a company or user ID.

export const TIERS = ["shared", "enterprise"] as const;
export type Tier = (typeof TIERS)[number];

export const tenantContextSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(["admin", "member"]),
  tier: z.enum(TIERS),
  requestId: z.uuid(),
  scopes: z.array(z.string()),
});

export type TenantContext = z.infer<typeof tenantContextSchema>;

/**
 * The company's isolation tier.
 *
 * Instruction 3 of step 7: there is only ONE business database so far, so
 * every company is on the shared tier and nothing can be routed wrongly.
 * Instruction 4 replaces this body (and only this body) with a lookup in the
 * `tenants` table that FAILS CLOSED when a company has no row: it never
 * defaults to "shared", or an enterprise company's writes could land in the
 * shared database. Async already, so callers won't change then.
 */
export async function resolveTier(_orgId: string): Promise<Tier> {
  return "shared";
}

/** Thrown when a handler runs without a tenant context. src/index.ts never lets that happen. */
export class MissingTenantError extends Error {
  constructor() {
    super("No signed-in user on this request. Reconnect the server to sign in again.");
  }
}

/** Reads the tenant context that src/index.ts attached to this request. Throws if there is none. */
export function requireTenant(ctx: Pick<ServerContext, "http">): TenantContext {
  const parsed = tenantContextSchema.safeParse(ctx.http?.authInfo?.extra?.tenant);
  if (!parsed.success) throw new MissingTenantError();
  return parsed.data;
}

/** True if the user let this app use `scope` when they connected. Scopes limit the APP; the role limits the PERSON. */
export function hasScope(tenant: Pick<TenantContext, "scopes">, scope: string): boolean {
  return tenant.scopes.includes(scope);
}

/** Packs the verified token and the tenant context into the MCP SDK's standard authInfo. */
export function toAuthInfo(
  token: string,
  clientId: string,
  resource: string,
  expiresAt: number | undefined,
  tenant: TenantContext,
): AuthInfo {
  return {
    token,
    clientId,
    scopes: tenant.scopes,
    ...(expiresAt !== undefined && { expiresAt }),
    resource: new URL(resource),
    extra: { tenant },
  };
}
