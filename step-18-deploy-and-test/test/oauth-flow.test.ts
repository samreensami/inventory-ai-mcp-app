import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE_URL, MCP_URL, type TestUser, addMember, callTool, createUser, postTool, removeMember } from "./helpers";
import { seedFixture } from "./sales-fixture";

// Step 17, integration group 1: the whole sign-in, as Claude and ChatGPT do
// it. The other tests sign their own tokens, so only this file proves that
// the tokens our authorization server really gives out work at /mcp.

const REDIRECT = "https://client.example/callback";
let ip = 10;

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function pkce() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

/** One browser: its cookies, and its own address, so sign-in limits don't mix between tests. */
class Browser {
  private cookies = new Map<string, string>();
  private readonly address = `198.51.100.${ip++}`;

  async fetch(url: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", this.address);
    if (this.cookies.size > 0) headers.set("cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await exports.default.fetch(new Request(url, { ...init, headers, redirect: "manual" }));
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(";")[0]!;
      this.cookies.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
    }
    return response;
  }

  post(path: string, body: unknown): Promise<Response> {
    return this.fetch(`${BASE_URL}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", origin: BASE_URL },
      body: JSON.stringify(body),
    });
  }
}

/** What the pages' own script sends back: only the parameters the server signed. */
function oauthQuery(pageUrl: string): string {
  const params = new URL(pageUrl).searchParams;
  const signed = new Set(params.getAll("ba_param"));
  const out = new URLSearchParams();
  for (const [k, v] of params) if (k === "sig" || k === "ba_param" || signed.has(k)) out.append(k, v);
  return out.toString();
}

const nextUrl = async (response: Response): Promise<string> => {
  const data = (await response.json()) as { url?: string; message?: string };
  expect(data.url, JSON.stringify(data)).toBeTypeOf("string");
  return new URL(data.url!, BASE_URL).href;
};

async function registerClient(browser: Browser): Promise<string> {
  const response = await browser.post("/oauth2/register", {
    client_name: "Flow test", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
  });
  expect(response.status).toBeLessThan(300);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** From "Connect" to the page after sign-in: /consent, or /select-company. */
async function signIn(user: TestUser, scope: string, allowedScopes?: string[]) {
  const browser = new Browser();
  const clientId = await registerClient(browser);
  // Registering always gives an app every scope, so a narrower one is set by hand.
  if (allowedScopes) await env.AUTH_DB.prepare(`UPDATE "oauthClient" SET "scopes" = ? WHERE "clientId" = ?`).bind(JSON.stringify(allowedScopes), clientId).run();
  const { verifier, challenge } = await pkce();
  const url = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
  url.search = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope, state: "state-123",
    code_challenge: challenge, code_challenge_method: "S256", resource: MCP_URL,
  }).toString();
  const toSignIn = await browser.fetch(url);
  const signInPage = new URL(toSignIn.headers.get("location") ?? "", BASE_URL).href;
  expect(new URL(signInPage).pathname).toBe("/sign-in");
  const page = await nextUrl(
    await browser.post("/sign-in/email", { email: user.email, password: "correct-horse-battery", oauth_query: oauthQuery(signInPage) }),
  );
  return { browser, clientId, verifier, page };
}

async function consent(browser: Browser, page: string, accept = true): Promise<URL> {
  expect(new URL(page).pathname).toBe("/consent");
  return new URL(await nextUrl(await browser.post("/oauth2/consent", { accept, oauth_query: oauthQuery(page) })));
}

interface Tokens {
  access_token: string;
  refresh_token?: string;
  scope?: string;
  error?: string;
}

async function tokenRequest(body: Record<string, string>): Promise<{ status: number; body: Tokens }> {
  const response = await new Browser().fetch(`${BASE_URL}/api/auth/oauth2/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  });
  return { status: response.status, body: (await response.json()) as Tokens };
}

const exchange = (clientId: string, code: string, verifier: string, redirect = REDIRECT) =>
  tokenRequest({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: verifier, redirect_uri: redirect, resource: MCP_URL });
const refresh = (clientId: string, refresh_token: string) =>
  tokenRequest({ grant_type: "refresh_token", client_id: clientId, refresh_token, resource: MCP_URL });

/** The whole way to a code, for a user with one company. */
async function toCode(user: TestUser, scope = "sales:read offline_access") {
  const { browser, clientId, verifier, page } = await signIn(user, scope);
  const back = await consent(browser, page);
  return { clientId, verifier, back, code: back.searchParams.get("code") ?? "" };
}

const claims = (token: string) => JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;

let user: TestUser;
beforeAll(async () => {
  user = await createUser("Flow company");
  await seedFixture(user.orgId);
});

describe("connect, use, refresh", () => {
  it("signs in, consents, exchanges the code, calls a tool, and refreshes", { timeout: 40_000 }, async () => {
    const { clientId, verifier, back, code } = await toCode(user);
    expect(back.href.startsWith(`${REDIRECT}?`)).toBe(true);
    expect(back.searchParams.get("state")).toBe("state-123");

    const first = await exchange(clientId, code, verifier);
    expect(first.status, JSON.stringify(first.body.error)).toBe(200);
    expect(claims(first.body.access_token)).toMatchObject({ sub: user.userId, org_id: user.orgId, iss: expect.stringContaining(BASE_URL) });
    const orders = await callTool(first.body.access_token, "list_orders");
    expect(JSON.stringify(orders.result?.structuredContent)).toContain("Alpha Traders");
    // Consent gave sales:read only, so a write asks for more instead of running.
    expect((await postTool(first.body.access_token, "create_order", {})).status).toBe(403);

    const second = await refresh(clientId, first.body.refresh_token ?? "");
    expect(second.status, JSON.stringify(second.body.error)).toBe(200);
    expect(claims(second.body.access_token)).toMatchObject({ sub: user.userId, org_id: user.orgId });
    expect((await postTool(second.body.access_token, "list_orders")).status).toBe(200);
    // Refreshing never widens what the person agreed to.
    expect((await postTool(second.body.access_token, "create_order", {})).status).toBe(403);
  });

  it("someone in two companies picks one, and the token is for that one only", { timeout: 40_000 }, async () => {
    const boss = await createUser("Second flow company");
    const both = await createUser("In two companies");
    await addMember(both, boss.orgId, "member");
    const { browser, clientId, verifier, page } = await signIn(both, "sales:read");
    expect(new URL(page).pathname).toBe("/select-company");
    expect((await browser.post("/organization/set-active", { organizationId: boss.orgId })).status).toBe(200);
    const consentUrl = await nextUrl(await browser.post("/oauth2/continue", { postLogin: true, oauth_query: oauthQuery(page) }));
    const back = await consent(browser, consentUrl);
    const { body } = await exchange(clientId, back.searchParams.get("code") ?? "", verifier);
    expect(claims(body.access_token).org_id).toBe(boss.orgId);
  });
});

describe("staying connected (step 18: ChatGPT asks only for sales:read)", () => {
  it("an app that doesn't ask for a refresh token gets one, shown on the consent page first", { timeout: 40_000 }, async () => {
    const { browser, clientId, verifier, page } = await signIn(user, "sales:read");
    expect(new URL(page).searchParams.get("scope")).toBe("sales:read offline_access");
    expect(await (await browser.fetch(page)).text()).toContain("Stay connected without signing in again");
    const back = await consent(browser, page);
    const first = await exchange(clientId, back.searchParams.get("code") ?? "", verifier);
    expect(first.body.refresh_token).toBeTypeOf("string");

    const second = await refresh(clientId, first.body.refresh_token ?? "");
    expect(second.status, JSON.stringify(second.body.error)).toBe(200);
    expect(claims(second.body.access_token)).toMatchObject({ sub: user.userId, org_id: user.orgId });
    expect((await postTool(second.body.access_token, "list_orders")).status).toBe(200);
    // Staying connected adds no right to change anything.
    expect(String(claims(second.body.access_token).scope).split(" ").sort()).toEqual(["offline_access", "sales:read"]);
    expect((await postTool(second.body.access_token, "create_order", {})).status).toBe(403);
  });

  it("an app allowed sales:read only still connects, without a refresh token", { timeout: 40_000 }, async () => {
    const { browser, clientId, verifier, page } = await signIn(user, "sales:read", ["sales:read"]);
    expect(new URL(page).searchParams.get("scope")).toBe("sales:read");
    const back = await consent(browser, page);
    const { status, body } = await exchange(clientId, back.searchParams.get("code") ?? "", verifier);
    expect(status).toBe(200);
    expect(body.refresh_token).toBeUndefined();
  });

  it("a scope we don't know is still refused", async () => {
    const browser = new Browser();
    const url = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    url.search = new URLSearchParams({
      response_type: "code", client_id: await registerClient(browser), redirect_uri: REDIRECT, scope: "sales:read everything", state: "s",
      code_challenge: (await pkce()).challenge, code_challenge_method: "S256", resource: MCP_URL,
    }).toString();
    expect((await browser.fetch(url)).headers.get("location")).toContain("error=invalid_scope");
  });

  it("the 401 and the resource metadata don't name offline_access, as the MCP spec asks", async () => {
    expect((await postTool(undefined, "list_orders")).headers.get("www-authenticate")).not.toContain("offline_access");
    const metadata = await exports.default.fetch(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`);
    expect(await metadata.text()).not.toContain("offline_access");
  });
});

describe("what is refused", () => {
  it("Deny gives the app an error and no code", async () => {
    const { browser, page } = await signIn(user, "sales:read");
    const back = await consent(browser, page, false);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.has("code")).toBe(false);
  });

  it("a stolen code is useless without the PKCE verifier, or with another redirect address", { timeout: 40_000 }, async () => {
    const other = (await pkce()).verifier;
    const a = await toCode(user);
    const wrongVerifier = await exchange(a.clientId, a.code, other);
    expect(wrongVerifier.status).toBeGreaterThanOrEqual(400);
    expect(wrongVerifier.body.access_token).toBeUndefined();

    const b = await toCode(user);
    const wrongAddress = await exchange(b.clientId, b.code, b.verifier, "https://evil.example/callback");
    expect(wrongAddress.status).toBeGreaterThanOrEqual(400);
    expect(wrongAddress.body.access_token).toBeUndefined();
  });

  it("a code works once", { timeout: 40_000 }, async () => {
    const { clientId, code, verifier } = await toCode(user);
    expect((await exchange(clientId, code, verifier)).status).toBe(200);
    const again = await exchange(clientId, code, verifier);
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect(again.body.access_token).toBeUndefined();
  });

  it("another app can't use this app's refresh token", { timeout: 40_000 }, async () => {
    const { clientId, code, verifier } = await toCode(user);
    const { body } = await exchange(clientId, code, verifier);
    const thief = await refresh(await registerClient(new Browser()), body.refresh_token ?? "");
    expect(thief.status).toBeGreaterThanOrEqual(400);
    expect(thief.body.access_token).toBeUndefined();
  });

  it("someone removed from the company can't get back in by refreshing", { timeout: 40_000 }, async () => {
    const leaver = await createUser("Flow leaver");
    const { clientId, code, verifier } = await toCode(leaver);
    const { body } = await exchange(clientId, code, verifier);
    expect((await postTool(body.access_token, "list_orders")).status).toBe(200);
    await removeMember(leaver, leaver.orgId);
    const refreshed = await refresh(clientId, body.refresh_token ?? "");
    // Whether or not a new token is issued, /mcp must refuse it.
    if (refreshed.body.access_token) expect((await postTool(refreshed.body.access_token, "list_orders")).status).toBe(401);
    else expect(refreshed.status).toBeGreaterThanOrEqual(400);
  });
});
