import { z } from "zod";

// The access-token claims /mcp relies on. requireMcpAuth has already checked
// the signature, issuer, audience (this server's /mcp URL), expiry, azp and
// required scope before these are parsed.
//
// What a request runs AS (company, user, role, tier) is the tenant context in
// src/tenant/context.ts, built from these claims in src/index.ts.
export const claimsSchema = z.object({
  sub: z.string().min(1),
  azp: z.string().min(1),
  // Step 16: exactly one audience. requireMcpAuth has checked that OUR URL is
  // among them, which a token meant for several servers would also pass. Any
  // of those servers could replay it here, so "one" makes it "only us".
  aud: z.union([z.string().min(1), z.array(z.string().min(1)).length(1)]),
  org_id: z.string().min(1),
  scope: z.string().default(""),
  // Required, not optional: a token without exp would never expire. Our
  // server always sets it, so we refuse one that doesn't rather than rely on
  // the verifier library to insist on it.
  exp: z.number().int().positive(),
});
