/// <reference types="vite/client" />
// (Vite's types, for import.meta.glob below.)
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { getAuth } from "../src/auth/auth";
import { ownerOf, userStateFor } from "../src/state/client";
import { toAuthInfo } from "../src/tenant/context";
import { BASE_URL, MCP_URL, type TestUser, addMember, callTool, createUser, expectMissingScope, postMcp, postTool, tokenFor } from "./helpers";

// Step 16, instruction 3: what a connection may do, and what it is told when
// it may not. SECURITY.md R3, R4, and part of R1 and R11.

/** Every tool and the scope it needs. Adding a tool without deciding here fails the first test. */
const TOOL_SCOPES: Record<string, "sales:read" | "sales:write" | "company:admin"> = {
  describe_schema: "sales:read",
  answer_business_question: "sales:read",
  compare_designs: "sales:read",
  list_orders: "sales:read",
  get_sales_summary: "sales:read",
  prepare_order: "sales:read",
  list_my_companies: "sales:read",
  get_company_settings: "sales:read",
  search_sales_policy: "sales:read",
  find_products: "sales:read",
  view_draft: "sales:read",
  get_import_status: "sales:read",
  get_report_status: "sales:read",
  list_recent_events: "sales:read",

  create_order: "sales:write",
  add_to_draft: "sales:write",
  clear_draft: "sales:write",
  submit_draft: "sales:write",
  bulk_import_orders: "sales:write",
  start_sales_report: "sales:write",
  generate_sales_report: "sales:write",
  subscribe_to_events: "sales:write",
  unsubscribe_from_events: "sales:write",

  list_company_members: "company:admin",
  update_company_settings: "company:admin",
  update_company_playbook: "company:admin",
  add_policy_document: "company:admin",
  approve_report: "company:admin",
  invite_member: "company:admin",
  remove_member: "company:admin",
};
const needing = (scope: string) => Object.keys(TOOL_SCOPES).filter((tool) => TOOL_SCOPES[tool] === scope);
const challengeOf = (response: Response) => response.headers.get("www-authenticate") ?? "";
const scopeOf = (response: Response) => / scope="([^"]*)"/.exec(challengeOf(response))?.[1];

let admin: TestUser;
let member: TestUser;
let readOnly: string;
beforeAll(async () => {
  admin = await createUser("Scope admin");
  member = await createUser("Scope member");
  await addMember(member, admin.orgId, "member");
  readOnly = await tokenFor(admin, { scopes: ["sales:read"] });
});

describe("a scope for every tool", () => {
  it("every tool on the server is in the list above, and every one that changes something needs more than sales:read", async () => {
    const response = await postMcp(readOnly, "tools/list");
    const { result } = (await response.json()) as { result: { tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] } };
    expect(result.tools.map((t) => t.name).sort()).toEqual(Object.keys(TOOL_SCOPES).sort());
    const writers = result.tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect(writers.filter((name) => TOOL_SCOPES[name] === "sales:read")).toEqual([]);
  });

  for (const scope of ["sales:write", "company:admin"]) {
    for (const tool of needing(scope)) {
      it(`${tool}: a read-only connection gets HTTP 403 naming ${scope}`, async () => {
        const response = await postTool(readOnly, tool);
        await expectMissingScope(response, scope);
        expect(scopeOf(response)).toBe(`sales:read ${scope}`);
      });
    }
  }

  it("a read tool works on a read-only connection", async () => {
    expect((await callTool(readOnly, "get_company_settings")).result?.isError).not.toBe(true);
  });

  it("the 403 also names the scopes the connection already has, so stepping up doesn't lose one", async () => {
    const token = await tokenFor(admin, { scopes: ["sales:read", "sales:write"] });
    expect(scopeOf(await postTool(token, "invite_member"))).toBe("sales:read sales:write company:admin");
  });

  it("a refused subscription registers nothing (R1: a read-only connection can't set one up)", async () => {
    const owner = ownerOf(admin);
    const subscriptions = () => userStateFor(owner).listSubscriptions(owner);
    await expectMissingScope(await postTool(readOnly, "subscribe_to_events", { events: ["order.created"] }), "sales:write");
    expect(await subscriptions()).toEqual([]);
    // The control: the same call with the scope does register one.
    await callTool(await tokenFor(admin), "subscribe_to_events", { events: ["order.created"] });
    expect((await subscriptions()).map((s) => s.name)).toEqual(["order.created"]);
  });

  it("tasks/update and tasks/cancel aren't tools, so they check sales:write themselves", async () => {
    for (const method of ["tasks/update", "tasks/cancel"]) {
      const body = async (token: string) => JSON.stringify(await (await postMcp(token, method, { taskId: "nope", inputResponses: {} }, "nope")).json());
      expect(await body(readOnly), method).toContain("sales:write");
      // The control: with the scope, the same call gets as far as looking for the task.
      expect(await body(await tokenFor(admin)), method).toContain("Task not found");
    }
  });
});

describe("the scope limits the app, the role limits the person", () => {
  it("a member with every scope is still refused by role on every admin tool", async () => {
    const token = await tokenFor(member, { orgId: admin.orgId });
    const people = { email: "someone@example.com" };
    for (const [tool, args] of [["list_company_members", {}], ["remove_member", people], ["invite_member", people]] as const) {
      const body = await callTool(token, tool, args);
      expect(body.result?.isError, tool).toBe(true);
      expect(body.result?.content?.[0]?.text, tool).toContain("Forbidden (403): ");
    }
  });

  it("a member without company:admin is refused by role, not sent to a consent screen that can't help", async () => {
    const token = await tokenFor(member, { orgId: admin.orgId, scopes: ["sales:read"] });
    const response = await postTool(token, "list_company_members");
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain("Forbidden (403): ");
  });

  it("an admin demoted after connecting is refused on the next call, with the same token and scopes", async () => {
    const boss = await createUser("Demoted boss");
    await addMember(boss, admin.orgId, "admin");
    const token = await tokenFor(boss, { orgId: admin.orgId });
    expect((await callTool(token, "list_company_members")).result?.isError).not.toBe(true);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(boss.userId, admin.orgId).run();
    const body = await callTool(token, "list_company_members");
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("Forbidden (403): ");
  });
});

describe("the first sign-in asks for as little as possible", () => {
  it("the first 401 asks for sales:read only", async () => {
    const response = await postTool(undefined, "list_orders");
    expect(response.status).toBe(401);
    expect(scopeOf(response)).toBe("sales:read");
  });
});

describe("the access token stays in the gate", () => {
  it("a token meant for this server AND another is refused", async () => {
    const auth = getAuth();
    const now = Math.floor(Date.now() / 1000);
    const sign = async (aud: string | string[]) =>
      (await auth.api.signJWT({
        body: {
          payload: {
            iss: (await auth.$context).baseURL, sub: admin.userId, aud, azp: "https://client.example/oauth/client.json",
            scope: "sales:read", org_id: admin.orgId, iat: now, exp: now + 300,
          },
        },
      })).token;
    const refused = await postTool(await sign([MCP_URL, "https://other-server.example/mcp"]), "get_company_settings");
    expect(refused.status).toBe(401);
    expect(challengeOf(refused)).toContain('error="invalid_token"');
    expect((await postTool(await sign([MCP_URL]), "get_company_settings")).status).toBe(200);
  });

  it("what handlers receive has no access token in it", () => {
    const tenant = { orgId: "o", userId: "u", role: "member" as const, tier: "shared" as const, databaseBinding: "HYPERDRIVE", requestId: crypto.randomUUID(), scopes: ["sales:read"] };
    expect(toAuthInfo("client", MCP_URL, 1, tenant).token).toBe("");
  });

  it("no module of ours reads the Authorization header, so none can pass the token on", () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    expect(Object.keys(sources).length).toBeGreaterThan(40);
    const readers = Object.keys(sources).filter((file) => /headers\.get\(\s*["']authorization["']|authInfo\??\.token/i.test(sources[file]!));
    expect(readers).toEqual([]);
  });
});

describe("the consent page (R3: a fake app)", () => {
  /** Registers an app, signs a user in, and follows the real flow to the consent page. */
  async function toConsent(appName: string, redirectUri: string): Promise<{ location: string; cookie: string }> {
    const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      exports.default.fetch(new Request(`${BASE_URL}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL, ...headers },
        body: JSON.stringify(body),
      }));
    const registered = await post("/oauth2/register", {
      client_name: appName, redirect_uris: [redirectUri], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"], response_types: ["code"],
    });
    const { client_id } = (await registered.json()) as { client_id: string };
    const user = await createUser("Consent reader");
    const signedIn = await post("/sign-in/email", { email: user.email, password: "correct-horse-battery" }, { "cf-connecting-ip": "203.0.113.77" });
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    const url = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
    url.search = new URLSearchParams({
      response_type: "code", client_id, redirect_uri: redirectUri, scope: "sales:read", state: "xyz",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", resource: MCP_URL,
    }).toString();
    const response = await exports.default.fetch(new Request(url, { redirect: "manual", headers: { cookie } }));
    const location = new URL(response.headers.get("location") ?? "", BASE_URL).href;
    expect(location).toContain("/consent?");
    return { location, cookie };
  }
  const open = async (url: string, cookie: string) => (await exports.default.fetch(new Request(url, { headers: { cookie } }))).text();

  it("shows where the access goes, and the app's name only as its own claim", async () => {
    const { location, cookie } = await toConsent("Claude <b>official</b>", "https://evil.example/callback");
    const html = await open(location, cookie);
    expect(html).toContain('<strong class="host">evil.example</strong>');
    expect(html).toMatch(/calls itself “Claude &#60;b&#62;official/);
    expect(html).toContain("hasn't checked that name");
    expect(html).toContain('id="allow"');
    expect(html).not.toContain("on your own computer");
  });

  it("warns when the access goes to an app on the person's own computer", async () => {
    const { location, cookie } = await toConsent("Local app", "http://localhost:6274/callback");
    expect(await open(location, cookie)).toContain("on your own computer");
  });

  it("a link whose destination was swapped or added to never shows an Allow button for it", async () => {
    const { location, cookie } = await toConsent("Swapped", "https://evil.example/callback");
    const swapped = new URL(location);
    swapped.searchParams.set("redirect_uri", "https://claude.ai/api/mcp/auth_callback");
    const html = await open(swapped.href, cookie);
    expect(html).not.toContain('id="allow"');
    expect(html).not.toContain("claude.ai");

    const bare = await open(`${BASE_URL}/consent?client_id=x&redirect_uri=https://claude.ai/cb&scope=sales:read`, cookie);
    expect(bare).not.toContain('id="allow"');
  });
});
