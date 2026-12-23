import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { APIError, betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { errorText } from "../log";
import { listMemberships } from "./memberships";

/**
 * Builds the Better Auth instance: our own OAuth authorization server, with
 * its users, sessions, companies and OAuth clients in D1.
 *
 * This file never imports "cloudflare:workers", so Better Auth's CLI can load
 * it in Node to generate the D1 schema (see auth.cli.config.ts). The Worker
 * builds the real instance in src/auth/auth.ts.
 */

// What a token can be used for. The server still checks the user's ROLE on
// every call: a scope says what the app may ask for, the role says what this
// person may do (book lesson 18.7).
// sales:write lets the app record orders (create_order); a connection that
// should only look at the data can be granted sales:read alone.
export const SCOPES = ["sales:read", "sales:write", "company:admin"] as const;
// Without sales:read a token is useless here, so /mcp refuses it outright.
export const REQUIRED_SCOPES = ["sales:read"] as const;

export const MCP_PATH = "/mcp";

export interface AuthConfig {
  db: D1Database;
  /** The Worker's public origin, e.g. https://learn-mcp-step-16.<you>.workers.dev */
  baseURL: string;
  secret: string;
  /**
   * Runs after Better Auth creates a company: the Worker passes one that puts
   * it on the shared tier (src/auth/auth.ts). Optional, because Better Auth's
   * CLI loads this file in Node, where there is no database binding.
   */
  onCompanyCreated?: (orgId: string) => Promise<void>;
}

/** At least 32 characters: the secret encrypts the JWT signing keys and signs every session and OAuth query. */
export const MIN_SECRET_LENGTH = 32;

export function createAuth({ db, baseURL, secret, onCompanyCreated }: AuthConfig) {
  // Fail closed. Without this check, a missing secret (forgot `cf workers secrets
  // update`) or the placeholder from .dev.vars.example would start the server
  // with a guessable key.
  if (!secret || secret.length < MIN_SECRET_LENGTH || secret === "replace-me") {
    throw new Error(
      `BETTER_AUTH_SECRET is missing or too short (needs ${MIN_SECRET_LENGTH}+ random characters). ` +
        "Set it with `npx cf workers secrets update BETTER_AUTH_SECRET`, or in .dev.vars for local work.",
    );
  }
  const resource = `${baseURL}${MCP_PATH}`;

  const auth = betterAuth({
    baseURL,
    secret,
    // Better Auth detects a D1 binding and uses its built-in D1 dialect.
    database: db,
    // No email is sent in this step, so accounts are usable straight away.
    // A client project would turn on email verification before go-live.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },
    // Counters live in D1, so every copy of the Worker shares them. In memory,
    // each copy would keep its own count and brute force would slip through.
    rateLimit: { enabled: true, storage: "database" },
    // Step 16: whose attempts to count. Cloudflare sets this header itself and
    // replaces any copy the caller sends; X-Forwarded-For (Better Auth's
    // default) can carry whatever the caller wrote.
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    // Step 16: only the message. Better Auth's extra details can hold the
    // email of someone who mistyped a password.
    logger: { log: (level, message) => console[level === "debug" ? "log" : level](`auth: ${errorText(message)}`) },
    telemetry: { enabled: false },

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. On first sign-up they get a
          // personal one, where they are the admin.
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name || user.email}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
    },

    plugins: [
      // Signs access tokens (JWTs) and publishes the public keys (JWKS), so
      // /mcp can check a token without a database lookup.
      jwt(),

      // Companies (tenants), members and roles. The creator is the admin;
      // people invited later join as members.
      organization({
        creatorRole: "admin",
        // The server sends no email, so the invitation link is passed on by
        // hand and could reach the wrong person. Accepting therefore needs a
        // signed-in user whose email is the invited one (Better Auth always
        // checks that) AND is verified (this line). See TENANCY.md section 11.
        requireEmailVerificationOnInvitation: true,
        organizationHooks: {
          // Every new company starts on the shared tier (TENANCY.md section 5).
          // If this fails the company still exists, with no placement, so its
          // requests are refused with a 503 until `npm run tenant:register`
          // fixes it. That is the safe way round: never a guessed database.
          afterCreateOrganization: async ({ organization }) => {
            if (!onCompanyCreated) return;
            try {
              await onCompanyCreated(organization.id);
            } catch (error) {
              console.error(
                `org:${organization.id} could not record the new company's tier:`,
                errorText(error),
              );
            }
          },
        },
      }),

      // The OAuth authorization server for MCP. It is built on Better Auth's
      // OAuth provider plugin, so we don't add oauthProvider() as well.
      mcp({
        // Tokens are audience-bound to this exact URL (RFC 8707), and it is
        // published as `resource` in the protected-resource metadata.
        resource,
        loginPage: "/sign-in",
        consentPage: "/consent",
        scopes: ["offline_access", ...SCOPES],
        // What a client registered by CIMD or DCR may ask for.
        clientRegistrationDefaultScopes: ["offline_access", ...SCOPES],
        // Dynamic Client Registration: deprecated in the 2026-07-28 spec but
        // still allowed, as the fallback for clients without CIMD. MCP clients
        // are public (no client secret), so registration can't require login.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        // Local MCP clients (MCP Inspector, Claude Code, Cursor) register an
        // http://localhost or 127.0.0.1 callback without saying they are
        // native apps. "infer" treats those as native; web clients such as
        // claude.ai and ChatGPT still need HTTPS redirect URIs.
        clientRegistrationDefaultApplicationType: "infer",

        // The company picker. After sign-in, a user in more than one company
        // goes to /select-company before consent. The company they pick
        // becomes the consent's reference ID, and from there the token's org_id.
        postLogin: {
          page: "/select-company",
          shouldRedirect: async ({ user, session, isContinuation }) => {
            const memberships = await listMemberships(db, user.id);
            if (memberships.length <= 1) return false;
            // Coming back from the picker proves nothing by itself: check that
            // the company they chose really is one of theirs.
            const chosen = activeOrganizationId(session);
            return !(isContinuation && memberships.some((m) => m.orgId === chosen));
          },
          consentReferenceId: async ({ user, session }) =>
            companyForConsent(await listMemberships(db, user.id), activeOrganizationId(session)),
        },

        // The chosen company goes into the access token. /mcp still re-checks
        // the membership and role in D1 on every request.
        customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
      }),

      // Client ID Metadata Documents: the client's ID is an HTTPS URL to its
      // own description (ChatGPT uses https://chatgpt.com/oauth/client.json).
      // The 2026-07-28 spec prefers this to DCR.
      cimd({
        metadataProfile: "mcp-2026-07-28",
        fetchClientMetadataResource: fetchMetadataWithoutRedirects,
      }),
    ],
  });

  return auth;
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * The company a new token will speak for: the user's only company, or the one
 * they picked on /select-company IF they are still a member of it. Anything
 * else (no pick, or a pick of a company that isn't theirs) is refused: a token
 * is never issued without a company, or for someone else's.
 */
export function companyForConsent(memberships: readonly { orgId: string }[], chosen: string | undefined): string {
  if (memberships.length === 1) return memberships[0]!.orgId;
  if (chosen && memberships.some((m) => m.orgId === chosen)) return chosen;
  throw new APIError("FORBIDDEN", { message: "Choose a company before connecting." });
}

function activeOrganizationId(session: Record<string, unknown>): string | undefined {
  const value = session.activeOrganizationId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Fetches a client's metadata document (or its jwks_uri) for the CIMD plugin.
 *
 * Redirects are never followed: a 301/302/303/307/308 comes back to the
 * plugin as it is, and the plugin refuses it, so a client ID URL can't bounce
 * us somewhere else. A 304 Not Modified also comes back as it is, which the
 * plugin needs to revalidate a cached document with If-None-Match.
 *
 * Why plain fetch is enough on Workers: outbound fetch() from a Worker goes
 * out through Cloudflare's network, which can't reach private or internal
 * addresses, and the Worker never resolves DNS itself. That is the platform's
 * version of the "resolve once, refuse special-use addresses" rule the
 * plugin's docs ask the transport to enforce.
 */
export async function fetchMetadataWithoutRedirects(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  return fetch(input, { ...init, redirect: "manual" });
}
