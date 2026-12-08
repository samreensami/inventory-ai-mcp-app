import type { AuthInfo, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Role } from "./memberships";

/**
 * Who is calling: the user, the company they chose when they connected, and
 * their CURRENT role in it. Built in src/index.ts from the verified token plus
 * a fresh membership lookup, then handed to the MCP handler as the request's
 * `authInfo`. Tools never take a user or company ID as input.
 */
export const identitySchema = z.object({
  userId: z.string().min(1),
  orgId: z.string().min(1),
  role: z.enum(["admin", "member"]),
  scopes: z.array(z.string()),
});

export type Identity = z.infer<typeof identitySchema>;

/**
 * The access-token claims /mcp relies on. requireMcpAuth has already checked
 * the signature, issuer, audience (this server's /mcp URL), expiry, azp and
 * required scope before these are parsed.
 */
export const claimsSchema = z.object({
  sub: z.string().min(1),
  azp: z.string().min(1),
  org_id: z.string().min(1),
  scope: z.string().default(""),
  // Required, not optional: a token without exp would never expire. Our
  // server always sets it, so we refuse one that doesn't rather than rely on
  // the verifier library to insist on it.
  exp: z.number().int().positive(),
});
export type { Role };

/** Thrown when a handler runs without a verified identity. index.ts never lets that happen. */
export class MissingIdentityError extends Error {
  constructor() {
    super("No signed-in user on this request. Reconnect the server to sign in again.");
  }
}

/** Reads the identity that index.ts attached to this request's authInfo. */
export function requireIdentity(ctx: Pick<ServerContext, "http">): Identity {
  const parsed = identitySchema.safeParse(ctx.http?.authInfo?.extra?.identity);
  if (!parsed.success) throw new MissingIdentityError();
  return parsed.data;
}

/** Packs the verified token and identity into the MCP SDK's standard authInfo. */
export function toAuthInfo(
  token: string,
  clientId: string,
  resource: string,
  expiresAt: number | undefined,
  identity: Identity,
): AuthInfo {
  return {
    token,
    clientId,
    scopes: identity.scopes,
    ...(expiresAt !== undefined && { expiresAt }),
    resource: new URL(resource),
    extra: { identity },
  };
}

export function hasScope(identity: Identity, scope: string): boolean {
  return identity.scopes.includes(scope);
}
