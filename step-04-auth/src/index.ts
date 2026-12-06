import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { getAuth } from "./auth/auth";
import { MCP_PATH, REQUIRED_SCOPES, SCOPES } from "./auth/create-auth";
import { type Identity, toAuthInfo } from "./auth/identity";
import { findRole } from "./auth/memberships";
import { consentPage, selectCompanyPage, signInPage } from "./auth/pages";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler keeps no request data:
// on every request it calls the factory to build a fresh MCP server.
// We pass a factory, never a server we built ahead of time.
const mcpHandler = createMcpHandler(() => createServer(notesChanged), { route: MCP_PATH });

// After a note is saved or deleted, tell clients to re-run resources/list.
// notify publishes notifications/resources/list_changed to every
// subscriptions/listen stream that this handler is holding open right now,
// in this Worker instance. Clients with no open stream simply refresh later.
function notesChanged(): void {
  mcpHandler.notify.resourcesChanged();
}

const RESOURCE = `${env.BETTER_AUTH_URL}${MCP_PATH}`;
const RESOURCE_METADATA_URL = `${env.BETTER_AUTH_URL}/.well-known/oauth-protected-resource${MCP_PATH}`;

// The claims we rely on. requireMcpAuth has already checked the signature,
// issuer, audience (this server's /mcp URL), expiry, azp and required scope.
const claimsSchema = z.object({
  sub: z.string().min(1),
  azp: z.string().min(1),
  org_id: z.string().min(1),
  scope: z.string().default(""),
  exp: z.number().optional(),
});

/**
 * 401 for a token that is valid but no longer good for anything: the user has
 * left the company it was issued for. The header sends the client back to
 * sign in (and pick a company) again.
 */
function noLongerMember(): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message: "You are no longer a member of this company. Reconnect to sign in again." },
      id: null,
    }),
    {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer error="invalid_token", error_description="membership revoked", resource_metadata="${RESOURCE_METADATA_URL}"`,
      },
    },
  );
}

function bearerToken(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.replace(/^(Bearer|DPoP)\s+/i, "");
}

/**
 * /mcp behind sign-in. No token, a bad token, or a token for another server
 * gets a 401 whose WWW-Authenticate header points at our protected-resource
 * metadata: that is how Claude and ChatGPT find where to sign in.
 */
const protectMcp = () => requireMcpAuth(
  getAuth(),
  async (request, rawClaims) => {
    const claims = claimsSchema.safeParse(rawClaims);
    // A token without a company is never issued (consentReferenceId fails
    // closed), so this only catches a malformed token.
    if (!claims.success) return noLongerMember();

    // The company comes ONLY from the verified token; the role comes from D1,
    // looked up fresh on every request.
    const role = await findRole(env.AUTH_DB, claims.data.sub, claims.data.org_id);
    if (role === null) return noLongerMember();

    const identity: Identity = {
      userId: claims.data.sub,
      orgId: claims.data.org_id,
      role,
      scopes: claims.data.scope.split(" ").filter(Boolean),
    };
    const authInfo = toAuthInfo(bearerToken(request), claims.data.azp, RESOURCE, claims.data.exp, identity);
    // The SDK's standard way to hand a verified caller to tools: they read
    // it from ctx.http.authInfo (see src/auth/identity.ts).
    return mcpHandler.fetch(request, { authInfo });
  },
  { resource: RESOURCE, requiredScopes: REQUIRED_SCOPES, challengeScopes: SCOPES },
);
// Built on the first /mcp request, after Better Auth is (see src/auth/auth.ts).
let protectedMcp: ReturnType<typeof protectMcp> | undefined;

const AUTH_DISCOVERY_PATHS = new Set([
  "/.well-known/oauth-protected-resource",
  `/.well-known/oauth-protected-resource${MCP_PATH}`,
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-authorization-server/api/auth",
]);

// The Worker entry point. It is an object with fetch(), not the handler itself,
// because Wrangler treats a default-exported function as a different kind of entry point.
export default {
  async fetch(request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === MCP_PATH) {
      protectedMcp ??= protectMcp();
      return protectedMcp(request);
    }

    // Better Auth: sign-in, the OAuth endpoints, JWKS, and the discovery
    // documents clients read after their first 401.
    if (pathname.startsWith("/api/auth/") || AUTH_DISCOVERY_PATHS.has(pathname)) {
      return getAuth().handler(request);
    }

    if (request.method === "GET") {
      if (pathname === "/sign-in") return signInPage();
      if (pathname === "/select-company") return selectCompanyPage(getAuth(), request);
      if (pathname === "/consent") return consentPage(getAuth(), request);
    }

    // A friendly hint for anyone who opens the Worker's URL in a browser.
    if (pathname === "/") {
      return new Response("MCP server is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
} satisfies ExportedHandler<Env>;
