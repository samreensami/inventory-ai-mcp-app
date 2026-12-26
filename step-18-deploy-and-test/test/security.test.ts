import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getAuth } from "../src/auth/auth";
import { SCOPES, createAuth, fetchMetadataWithoutRedirects } from "../src/auth/create-auth";
import { claimsSchema } from "../src/auth/identity";
import { BASE_URL, MCP_URL, type TestUser, createUser } from "./helpers";

// The security review from step 4, instruction 8: one test per check.

const PROTOCOL_VERSION = "2026-07-28";

/** POSTs tools/list to /mcp with a bearer token (and optionally a browser Origin). */
function listTools(token: string, origin?: string): Promise<Response> {
  return exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/list",
        host: "localhost:8787",
        authorization: `Bearer ${token}`,
        ...(origin && { origin }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
}

/** Signs a token with the server's own key, overriding any claim (undefined removes it). */
async function signToken(user: TestUser, claims: Record<string, unknown> = {}): Promise<string> {
  const auth = getAuth();
  const { baseURL } = await auth.$context;
  const now = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    iss: baseURL,
    sub: user.userId,
    aud: MCP_URL,
    azp: "https://client.example/oauth/client.json",
    scope: SCOPES.join(" "),
    org_id: user.orgId,
    iat: now,
    exp: now + 300,
    ...claims,
  };
  for (const key of Object.keys(payload)) if (payload[key] === undefined) delete payload[key];
  return (await auth.api.signJWT({ body: { payload } })).token;
}

const b64url = (value: string) => btoa(value).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

describe("token validation", () => {
  it("accepts a well-formed token (the control case)", async () => {
    expect((await listTools(await signToken(await createUser()))).status).toBe(200);
  });

  it("rejects a token from another issuer, even though our key signed it", async () => {
    const token = await signToken(await createUser(), { iss: "https://evil.example" });
    expect((await listTools(token)).status).toBe(401);
  });

  it("rejects an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const token = await signToken(await createUser(), { iat: now - 1200, exp: now - 600 });
    expect((await listTools(token)).status).toBe(401);
  });

  it("refuses claims with no exp, which would otherwise never expire", () => {
    // Better Auth's signJWT always adds an exp, so we test the claims check
    // that index.ts applies after verification directly.
    const claims = { sub: "u1", azp: "https://client.example/c.json", aud: MCP_URL, org_id: "o1", scope: "sales:read" };
    expect(claimsSchema.safeParse(claims).success).toBe(false);
    expect(claimsSchema.safeParse({ ...claims, exp: Math.floor(Date.now() / 1000) + 60 }).success).toBe(true);
  });

  it("rejects a token whose payload was changed after signing", async () => {
    const victim = await createUser("Victim");
    const attacker = await createUser("Attacker");
    const [header, , signature] = (await signToken(attacker)).split(".");
    // The attacker's signature on a payload that claims to be the victim.
    const victimPayload = (await signToken(victim)).split(".")[1];
    expect((await listTools(`${header}.${victimPayload}.${signature}`)).status).toBe(401);
  });

  it('rejects an unsigned token (alg "none")', async () => {
    const user = await createUser();
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: "none", typ: "JWT" }));
    const payload = b64url(
      JSON.stringify({ iss: BASE_URL, sub: user.userId, aud: MCP_URL, scope: SCOPES.join(" "), org_id: user.orgId, exp: now + 300 }),
    );
    expect((await listTools(`${header}.${payload}.`)).status).toBe(401);
  });
});

describe("redirect URIs", () => {
  /** Registers a public client (the DCR fallback) with one redirect URI. */
  async function registerClient(redirectUri: string): Promise<string> {
    const response = await exports.default.fetch(
      new Request(`${BASE_URL}/api/auth/oauth2/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Test client",
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"],
        }),
      }),
    );
    expect(response.status).toBeLessThan(300);
    return ((await response.json()) as { client_id: string }).client_id;
  }

  function authorize(clientId: string, redirectUri: string): Promise<Response> {
    const url = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      scope: "sales:read",
      state: "xyz",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: MCP_URL,
    }).toString();
    return exports.default.fetch(new Request(url, { redirect: "manual" }));
  }

  it("goes on to sign-in when the redirect URI matches the registered one", async () => {
    const clientId = await registerClient("https://good.example/callback");
    const response = await authorize(clientId, "https://good.example/callback");
    expect(response.headers.get("location") ?? "").toContain("/sign-in");
  });

  it("never sends the user to a redirect URI the client did not register", async () => {
    const clientId = await registerClient("https://good.example/callback");
    for (const uri of ["https://evil.example/callback", "https://good.example/callback/../evil", "https://good.example.evil.example/callback"]) {
      const response = await authorize(clientId, uri);
      expect(response.headers.get("location") ?? "").not.toMatch(/evil|sign-in/);
    }
  });
});

describe("secret handling", () => {
  it.each([
    ["missing", ""],
    ["the .dev.vars.example placeholder", "replace-me"],
    ["too short", "short-secret-123"],
  ])("refuses to start with a %s BETTER_AUTH_SECRET", (_label, secret) => {
    expect(() => createAuth({ db: env.AUTH_DB, baseURL: BASE_URL, secret })).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("keeps the JWT signing keys encrypted in D1, never in plain text", async () => {
    await signToken(await createUser()); // makes sure a key exists
    const row = await env.AUTH_DB.prepare('SELECT "privateKey" FROM "jwks" LIMIT 1').first<{ privateKey: string }>();
    expect(row?.privateKey).toBeTruthy();
    expect(row!.privateKey).not.toMatch(/"d"\s*:|BEGIN PRIVATE KEY/);
  });
});

describe("CORS and origins", () => {
  it("sends no Access-Control-Allow-Origin from /mcp", async () => {
    const response = await listTools(await signToken(await createUser()));
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("refuses /mcp requests from a foreign browser Origin (DNS rebinding)", async () => {
    const response = await listTools(await signToken(await createUser()), "https://evil.example");
    expect(response.status).toBe(403);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("refuses a sign-in posted from a foreign Origin (CSRF)", async () => {
    const user = await createUser();
    const response = await exports.default.fetch(
      new Request(`${BASE_URL}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { origin: "https://evil.example", "content-type": "application/json" },
        body: JSON.stringify({ email: user.email, password: "correct-horse-battery" }),
      }),
    );
    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
  });
});

describe("CIMD metadata fetcher: no redirects, but 304 passes", () => {
  afterEach(() => vi.restoreAllMocks());

  const doc = (clientId: string) =>
    new Response(
      JSON.stringify({
        client_id: clientId,
        client_name: "Test CIMD client",
        redirect_uris: ["https://cimd-client.example/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
      { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } },
    );

  /**
   * Stands in for the network. Like the real runtime, it answers a redirect
   * with the 3xx itself when redirect is "manual", and otherwise "follows" it
   * to a valid-looking document, so a fetcher that followed would get a 200.
   */
  function stubNetwork(status: number) {
    return vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (status === 304) return new Response(null, { status: 304, headers: { etag: '"v1"' } });
      if (init?.redirect !== "manual") return doc(url);
      return new Response(null, { status, headers: { location: "https://attacker.example/client.json" } });
    });
  }

  it.each([301, 302, 303, 307, 308])("returns a %i as it is, without following it", async (status) => {
    const network = stubNetwork(status);
    const response = await fetchMetadataWithoutRedirects("https://cimd-client.example/client.json", {
      redirect: "follow", // even if the caller asks to follow, we don't
    });
    expect(response.status).toBe(status);
    expect(response.redirected).toBe(false);
    expect(network).toHaveBeenCalledTimes(1);
    expect(network.mock.calls[0]![1]?.redirect).toBe("manual");
  });

  it("passes a 304 Not Modified through, so a cached document can be revalidated", async () => {
    const network = stubNetwork(304);
    const response = await fetchMetadataWithoutRedirects("https://cimd-client.example/client.json", {
      headers: { "if-none-match": '"v1"' },
    });
    expect(response.status).toBe(304);
    expect(new Headers(network.mock.calls[0]![1]?.headers).get("if-none-match")).toBe('"v1"');
  });

  function authorizeAs(clientId: string): Promise<Response> {
    const url = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: "https://cimd-client.example/callback",
      scope: "sales:read",
      state: "xyz",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      resource: MCP_URL,
    }).toString();
    return exports.default.fetch(new Request(url, { redirect: "manual" }));
  }

  it("lets a CIMD client whose document loads go on to sign-in (the control case)", async () => {
    const clientId = `https://cimd-client.example/ok-${crypto.randomUUID()}.json`;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => doc(clientId));
    const response = await authorizeAs(clientId);
    expect(response.headers.get("location") ?? "").toContain("/sign-in");
  });

  it.each([301, 302, 303, 307, 308])("refuses a CIMD client whose document URL answers %i", async (status) => {
    const clientId = `https://cimd-client.example/redirect-${status}-${crypto.randomUUID()}.json`;
    stubNetwork(status);
    const response = await authorizeAs(clientId);
    expect(response.headers.get("location") ?? "").not.toContain("/sign-in");
  });
});
