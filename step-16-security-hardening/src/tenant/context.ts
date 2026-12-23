import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { CallNote } from "../audit/call";

// The tenant context: WHO is calling, for WHICH company, with what rights,
// on which tier. src/index.ts resolves it ONCE per request, before the MCP
// handler runs, and every tool, resource and prompt reads it through
// requireTenant(). See TENANCY.md section 4.
//
// Where each field comes from:
//   orgId     the verified token's org_id claim, chosen when the user connected
//   userId    the verified token's sub claim
//   role      the member table in D1, read fresh on THIS request
//   tier             the tenants table in the shared database (findPlacement)
//   databaseBinding  the same row: the Hyperdrive binding for this company's
//                    data. Only forTenant() uses it; tools just pass the
//                    whole context along and never look at it.
//   requestId        a new random ID per request, for logs and the tenant envelope
//   scopes           the verified token's scope claim
// Never from tool input: no tool takes a company or user ID.

export const TIERS = ["shared", "enterprise"] as const;
export type Tier = (typeof TIERS)[number];

export const tenantContextSchema = z.object({
  orgId: z.string().min(1),
  userId: z.string().min(1),
  role: z.enum(["admin", "member"]),
  tier: z.enum(TIERS),
  databaseBinding: z.string().regex(/^HYPERDRIVE(_TENANT_[A-Z0-9]+)?$/),
  requestId: z.uuid(),
  scopes: z.array(z.string()),
});

export type TenantContext = z.infer<typeof tenantContextSchema>;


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

/**
 * Packs the caller into the MCP SDK's standard authInfo. The raw access token
 * is left out on purpose (step 16): nothing here needs it once it is verified,
 * and a handler that never sees it can't log it, return it or pass it on to
 * another service. The SDK's type wants a string, so it gets an empty one.
 */
export function toAuthInfo(
  clientId: string,
  resource: string,
  expiresAt: number | undefined,
  tenant: TenantContext,
  /** What the audit log will say about this request (src/audit/call.ts). */
  call: CallNote | null = null,
): AuthInfo {
  return {
    token: "",
    clientId,
    scopes: tenant.scopes,
    ...(expiresAt !== undefined && { expiresAt }),
    resource: new URL(resource),
    extra: { tenant, call },
  };
}
