import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { env, waitUntil } from "cloudflare:workers";
import { auditCall } from "./audit/audit";
import { readCall } from "./audit/call";
import { getAuth } from "./auth/auth";
import { handleAuth } from "./auth/stay-connected";
import { isClosedAuthPath } from "./auth/closed-endpoints";
import { MCP_PATH, REQUIRED_SCOPES } from "./auth/create-auth";
import { claimsSchema } from "./auth/identity";
import { findRole } from "./auth/memberships";
import { acceptInvitationPage, consentPage, selectCompanyPage, signInPage, webhookSecretsPage } from "./auth/pages";
import { createServer } from "./server";
import { logLine } from "./log";
import { requestLimitWait } from "./state/client";
// Step 11: the Durable Object class, exported so the runtime can run it
// (declared in cloudflare.config.ts with exports.durableObject).
export { UserState } from "./state/user-state";
// Step 13: the Workflow class (declared in cloudflare.config.ts with exports.workflow).
export { SalesReportWorkflow } from "./reports/workflow";
import { DatabaseUnavailableError, findPlacement } from "./db/tenant";
import { type TenantContext, toAuthInfo } from "./tenant/context";
import { handleQueueBatch } from "./imports/consumer";

// Created once, when the Worker starts. The handler keeps no request data:
// on every request it calls the factory to build a fresh MCP server.
// We pass a factory, never a server we built ahead of time.
//
// corsOptions: false — no Access-Control-Allow-Origin on /mcp. Claude and
// ChatGPT call the server from their own backends, not from a web page, so
// no browser page needs to read our answers. The handler still refuses
// requests that carry a foreign browser Origin (DNS-rebinding protection).
const mcpHandler = createMcpHandler(() => createServer(), { route: MCP_PATH, corsOptions: false });

const RESOURCE = `${env.BETTER_AUTH_URL}${MCP_PATH}`;
const RESOURCE_METADATA_URL = `${env.BETTER_AUTH_URL}/.well-known/oauth-protected-resource${MCP_PATH}`;

/**
 * 401 for a token whose signature is fine but whose claims are not: no
 * company, no expiry, or more than one audience. Our server never issues one.
 */
function invalidToken(): Response {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "This access token can't be used here. Reconnect to sign in again." }, id: null }),
    {
      status: 401,
      headers: {
        "content-type": "application/json",
        "www-authenticate": `Bearer error="invalid_token", error_description="unusable claims", resource_metadata="${RESOURCE_METADATA_URL}"`,
      },
    },
  );
}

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

/**
 * 503 when the company's data can't be reached: its database didn't answer,
 * or the company has no placement in the tenants table. The token is fine,
 * so this is not a 401: signing in again wouldn't help.
 */
function unavailable(message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status: 503,
    headers: { "content-type": "application/json", "retry-after": "30" },
  });
}

/** 429 when this person has sent too many requests in the last minute (src/state/user-state.ts, LIMITS.request). */
function tooManyRequests(seconds: number): Response {
  const message = `Too many requests. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`;
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(seconds) },
  });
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
    if (!claims.success) return invalidToken();

    // The tenant context, resolved ONCE for this request (TENANCY.md section 4).
    // The company comes ONLY from the verified token. Membership and role come
    // from D1, looked up fresh on every request, so a removed member is refused
    // here and a demoted admin is a plain member on their very next call.
    const requestId = crypto.randomUUID();
    const who = { orgId: claims.data.org_id, userId: claims.data.sub, requestId };
    // Step 17: a request stopped here never reaches a tool, so it has no audit
    // line. This one says that it was stopped, and why.
    const stopped = (reason: string, action?: string) => logLine("warn", "request_stopped", { ...who, action, reason });
    const role = await findRole(env.AUTH_DB, claims.data.sub, claims.data.org_id);
    if (role === null) {
      stopped("not_a_member");
      return noLongerMember();
    }

    // Step 16: before any business database is touched, so a flood stays cheap.
    const wait = await requestLimitWait({ orgId: claims.data.org_id, userId: claims.data.sub });
    if (wait !== null) {
      stopped("too_many_requests");
      return tooManyRequests(wait);
    }

    // Which tool this is, read before the SDK can refuse the call by itself.
    const read = await readCall(request);
    if ("refused" in read) return read.refused;

    // Which database holds this company's data. No placement: refuse, never
    // guess the shared database (TENANCY.md section 4).
    let placement;
    try {
      placement = await findPlacement(claims.data.org_id, requestId);
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) {
        stopped("database", read.call?.action);
        return unavailable("The sales database did not respond. Try again in a moment.");
      }
      throw error;
    }
    if (placement === null) {
      stopped("company_not_set_up", read.call?.action);
      return unavailable("This company isn't set up on the server yet. Ask Stockroom support to finish setting it up.");
    }

    const tenant: TenantContext = {
      orgId: claims.data.org_id,
      userId: claims.data.sub,
      role,
      tier: placement.tier,
      databaseBinding: placement.databaseBinding,
      requestId,
      scopes: claims.data.scope.split(" ").filter(Boolean),
    };
    const authInfo = toAuthInfo(claims.data.azp, RESOURCE, claims.data.exp, tenant, read.call);
    // The SDK's standard way to hand a verified caller to handlers: they read
    // it from ctx.http.authInfo, only through requireTenant() (src/tenant/context.ts).
    const answer = mcpHandler.fetch(read.request, { authInfo });
    // Registered before the tool finishes, so the call is recorded even if the client hangs up.
    if (read.call) waitUntil(auditCall(tenant, claims.data.azp, read.call, answer));
    return answer;
  },
  // Step 16: the first 401 asks for sales:read only (challengeScopes defaults
  // to requiredScopes). A tool that needs more answers 403 and names the extra
  // scope (src/auth/tool-scopes.ts), so nobody is asked for admin rights just
  // to read a report.
  { resource: RESOURCE, requiredScopes: REQUIRED_SCOPES },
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
// because the Workers build tools treat a default-exported function as a different kind of entry point.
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
      if (isClosedAuthPath(pathname)) return new Response("Not found\n", { status: 404 });
      return handleAuth(getAuth(), request);
    }

    if (request.method === "GET") {
      if (pathname === "/sign-in") return signInPage();
      if (pathname === "/select-company") return selectCompanyPage(getAuth(), request);
      if (pathname === "/accept-invitation") return acceptInvitationPage(getAuth(), request);
      if (pathname === "/consent") return consentPage(getAuth(), request);
      if (pathname === "/webhook-secrets") return webhookSecretsPage(getAuth(), request);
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

  // Step 12: the consumer for both order-import queues (cloudflare.config.ts
  // triggers). Each message is acked or retried on its own (src/imports/consumer.ts).
  async queue(batch): Promise<void> {
    if (batch.queue === env.IMPORT_QUEUE) return handleQueueBatch(batch, false);
    if (batch.queue === env.IMPORT_DLQ) return handleQueueBatch(batch, true);
    // A queue this Worker doesn't know: retry rather than lose the messages.
    logLine("error", "unknown_queue", { queue: batch.queue, messages: batch.messages.length });
    batch.retryAll();
  },
} satisfies ExportedHandler<Env>;
