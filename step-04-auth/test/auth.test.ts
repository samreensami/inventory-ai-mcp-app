import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { BASE_URL, MCP_URL, addMember, createUser, removeMember, tokenFor } from "./helpers";

const PROTOCOL_VERSION = "2026-07-28";

interface ToolBody {
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

/** POSTs one tools/call to /mcp, with an optional bearer token. */
async function postTool(
  token: string | undefined,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Response> {
  return exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/call",
        "mcp-name": name,
        host: "localhost:8787",
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
}

async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolBody> {
  const response = await postTool(token, name, args);
  expect(response.status).toBe(200);
  return (await response.json()) as ToolBody;
}

const getJson = async (path: string) => {
  const response = await exports.default.fetch(new Request(`${BASE_URL}${path}`));
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

describe("discovery: how Claude and ChatGPT find where to sign in", () => {
  it("answers /mcp without a token with 401 and a pointer to the resource metadata", async () => {
    const response = await postTool(undefined, "list_notes");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("serves protected-resource metadata naming /mcp and our authorization server", async () => {
    const { status, body } = await getJson("/.well-known/oauth-protected-resource/mcp");
    expect(status).toBe(200);
    expect(body.resource).toBe(MCP_URL);
    const servers = body.authorization_servers as string[];
    expect(servers).toHaveLength(1);
    expect(servers[0]).toMatch(new RegExp(`^${BASE_URL}`));
  });

  it("serves authorization-server metadata with CIMD first and DCR as the fallback", async () => {
    const prm = await getJson("/.well-known/oauth-protected-resource/mcp");
    const issuer = new URL((prm.body.authorization_servers as string[])[0]!);
    // RFC 8414: the well-known path goes BEFORE the issuer's own path.
    const path = `/.well-known/oauth-authorization-server${issuer.pathname.replace(/\/$/, "")}`;
    const { status, body } = await getJson(path);
    expect(status).toBe(200);
    expect(body.issuer).toBe(issuer.href.replace(/\/$/, ""));
    expect(body.client_id_metadata_document_supported).toBe(true);
    expect(body.registration_endpoint).toBeTruthy();
    expect(body.code_challenge_methods_supported).toContain("S256");
  });
});

describe("tokens: only ours, only for this server", () => {
  it("rejects a token signed for a different audience", async () => {
    const user = await createUser();
    const token = await tokenFor(user, { audience: "https://other-server.example/mcp" });
    expect((await postTool(token, "list_notes")).status).toBe(401);
  });

  it("rejects a token that is not a JWT at all", async () => {
    expect((await postTool("not-a-real-token", "list_notes")).status).toBe(401);
  });

  it("refuses a token without the notes:read scope with 403 insufficient_scope", async () => {
    const user = await createUser();
    const token = await tokenFor(user, { scopes: ["notes:write"] });
    const response = await postTool(token, "list_notes");
    expect(response.status).toBe(403);
    expect(response.headers.get("www-authenticate")).toContain("insufficient_scope");
  });

  it("won't let a read-only connection save notes", async () => {
    const user = await createUser();
    const token = await tokenFor(user, { scopes: ["notes:read"] });
    const body = await callTool(token, "create_note", { account: "X", text: "y" });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("notes:write");
  });
});

describe("companies and roles", () => {
  it("gives every new user a personal company where they are the admin", async () => {
    const user = await createUser("Ayesha");
    const body = await callTool(await tokenFor(user), "list_company_members");
    expect(body.result?.isError).toBeFalsy();
    expect(body.result?.structuredContent?.members).toEqual([
      expect.objectContaining({ userId: user.userId, role: "admin" }),
    ]);
  });

  it("returns a 403-style tool error when a member calls the admin-only tool", async () => {
    const admin = await createUser("Admin");
    const member = await createUser("Member");
    await addMember(member, admin.orgId, "member");

    const body = await callTool(await tokenFor(member, { orgId: admin.orgId }), "list_company_members");
    expect(body.error).toBeUndefined();
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("Forbidden (403)");

    // The admin of the same company sees both people.
    const asAdmin = await callTool(await tokenFor(admin), "list_company_members");
    const members = asAdmin.result?.structuredContent?.members as { userId: string; role: string }[];
    expect(members.map((m) => [m.userId, m.role]).sort()).toEqual(
      [
        [admin.userId, "admin"],
        [member.userId, "member"],
      ].sort(),
    );
  });

  it("applies a demotion on the very next call, without a new token", async () => {
    const owner = await createUser("Owner");
    const helper = await createUser("Helper");
    await addMember(helper, owner.orgId, "admin");
    const token = await tokenFor(helper, { orgId: owner.orgId });
    expect((await callTool(token, "list_company_members")).result?.isError).toBeFalsy();

    await removeMember(helper, owner.orgId);
    await addMember(helper, owner.orgId, "member");
    expect((await callTool(token, "list_company_members")).result?.isError).toBe(true);
  });

  it("refuses a token for a company the user has been removed from", async () => {
    const owner = await createUser("Owner");
    const leaver = await createUser("Leaver");
    await addMember(leaver, owner.orgId, "member");
    const token = await tokenFor(leaver, { orgId: owner.orgId });
    expect((await postTool(token, "list_notes")).status).toBe(200);

    await removeMember(leaver, owner.orgId);
    const response = await postTool(token, "list_notes");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("refuses a token naming a company the user never belonged to", async () => {
    const outsider = await createUser("Outsider");
    const other = await createUser("Other");
    const token = await tokenFor(outsider, { orgId: other.orgId });
    expect((await postTool(token, "list_notes")).status).toBe(401);
  });
});

describe("notes are per user (tenant isolation)", () => {
  it("never shows, returns or deletes another user's note, even with its ID", async () => {
    const alice = await createUser("Alice");
    const bob = await createUser("Bob");
    const aliceToken = await tokenFor(alice);
    const bobToken = await tokenFor(bob);

    const created = await callTool(aliceToken, "create_note", { account: "Karachi Foods", text: "Alice's secret" });
    const id = created.result?.structuredContent?.id as string;

    // Bob guesses (or was told) the ID: every path still says "no such note".
    expect((await callTool(bobToken, "get_note", { id })).result?.isError).toBe(true);
    expect((await callTool(bobToken, "delete_note", { id })).result?.isError).toBe(true);
    const bobList = (await callTool(bobToken, "list_notes")).result?.structuredContent?.notes as { id: string }[];
    expect(bobList.map((n) => n.id)).not.toContain(id);

    // And Alice still has it: Bob's delete did nothing.
    expect((await callTool(aliceToken, "get_note", { id })).result?.structuredContent?.text).toBe("Alice's secret");
  });

  it("keeps two people in the SAME company apart too", async () => {
    const admin = await createUser("Admin");
    const colleague = await createUser("Colleague");
    await addMember(colleague, admin.orgId, "member");
    const adminToken = await tokenFor(admin);
    const colleagueToken = await tokenFor(colleague, { orgId: admin.orgId });

    const created = await callTool(adminToken, "create_note", { account: "Lahore Mart", text: "admin only" });
    const id = created.result?.structuredContent?.id as string;
    expect((await callTool(colleagueToken, "get_note", { id })).result?.isError).toBe(true);
  });

  it("keeps one user's notes in one company out of their other company", async () => {
    const user = await createUser("Two hats");
    const other = await createUser("Other company admin");
    await addMember(user, other.orgId, "member");

    const inPersonal = await callTool(await tokenFor(user), "create_note", { account: "A", text: "personal" });
    const id = inPersonal.result?.structuredContent?.id as string;
    const asOtherCompany = await tokenFor(user, { orgId: other.orgId });
    expect((await callTool(asOtherCompany, "get_note", { id })).result?.isError).toBe(true);
  });
});

describe("sign-in pages", () => {
  it("serves the sign-in page with a strict content security policy", async () => {
    const response = await exports.default.fetch(new Request(`${BASE_URL}/sign-in`));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Sign in to Stockroom notes");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/script-src 'nonce-[0-9a-f-]+'/);
  });
});
