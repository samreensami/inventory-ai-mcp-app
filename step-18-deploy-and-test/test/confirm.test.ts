import { env } from "cloudflare:workers";
import { createRequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { findRole } from "../src/auth/memberships";
import { CONFIRM_TTL_SECONDS, FORM_KEY, bindingFor, quote } from "../src/confirm/confirm";
import { ownerOf, userStateFor } from "../src/state/client";
import { type TestUser, type ToolBody, addMember, callConfirmed, callTool, createUser, postMcp, tokenFor, tokenIn } from "./helpers";
import { seedFixture } from "./sales-fixture";

// Step 16, instruction 4: nothing risky happens without a confirmation, and a
// confirmation is good for one person, one company, one app, one action, once.

const FORMS = { elicitation: { form: {} } };

type Asked = {
  result?: ToolBody["result"] & {
    resultType?: string;
    requestState?: string;
    inputRequests?: Record<string, { method: string; params: { mode?: string; message: string; requestedSchema: { properties: Record<string, unknown> } } }>;
  };
  error?: { code: number; message: string };
};

/** One tools/call from a client that can show forms, optionally with the person's answer and the sealed state. */
async function call(token: string, tool: string, args: Record<string, unknown>, retry: { typed?: string; action?: string; state?: string } = {}): Promise<Asked> {
  const answered = retry.typed !== undefined || retry.action !== undefined;
  const params = {
    name: tool,
    arguments: args,
    ...(answered && { inputResponses: { [FORM_KEY]: { action: retry.action ?? "accept", ...(retry.typed !== undefined && { content: { typed: retry.typed } }) } } }),
    ...(retry.state !== undefined && { requestState: retry.state }),
  };
  return (await (await postMcp(token, "tools/call", params, tool, FORMS)).json()) as Asked;
}

const textOf = (body: { result?: { content?: { text: string }[] } | undefined }) => body.result?.content?.[0]?.text ?? "";
const REFUSED = "This confirmation can't be used";

let admin: TestUser;
let adminToken: string;
let otherAdmin: TestUser; // an admin of the SAME company
let outsider: TestUser; // an admin of another company
let target: TestUser; // the member everyone tries to remove
const stillHere = async () => (await findRole(env.AUTH_DB, target.userId, admin.orgId)) !== null;

/** Asks to remove the target, and returns the sealed state. */
async function askToRemove(token = adminToken): Promise<string> {
  const asked = await call(token, "remove_member", { email: target.email });
  expect(asked.result?.resultType, JSON.stringify(asked)).toBe("input_required");
  return asked.result!.requestState!;
}
const yes = (state: string) => ({ typed: target.email, state });

beforeAll(async () => {
  admin = await createUser("Confirm admin");
  otherAdmin = await createUser("Confirm other admin");
  outsider = await createUser("Confirm outsider");
  target = await createUser("Confirm target");
  await addMember(otherAdmin, admin.orgId, "admin");
  await addMember(target, admin.orgId, "member");
  adminToken = await tokenFor(admin);
  await seedFixture(admin.orgId);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("asking with a form", () => {
  it("says exactly what will happen, what to type, and does nothing yet", async () => {
    const asked = await call(adminToken, "remove_member", { email: target.email });
    expect(asked.result?.resultType).toBe("input_required");
    const form = asked.result?.inputRequests?.[FORM_KEY];
    expect(form?.method).toBe("elicitation/create");
    expect(form?.params.message).toContain(`Remove ${target.email} (member) from your company?`);
    expect(form?.params.message).toContain(`To confirm, type: ${target.email}`);
    // Never a field for a password, a token or a card.
    expect(Object.keys(form!.params.requestedSchema.properties)).toEqual(["typed"]);
    expect(await stillHere()).toBe(true);
  });

  it("the right answer does it, once: the same confirmation can't be used again", async () => {
    const leaver = await createUser("Confirm leaver");
    await addMember(leaver, admin.orgId, "member");
    const args = { email: leaver.email };
    const state = (await call(adminToken, "remove_member", args)).result!.requestState!;
    const done = await call(adminToken, "remove_member", args, { typed: leaver.email, state });
    expect(done.result?.isError, textOf(done)).toBeFalsy();
    expect(await findRole(env.AUTH_DB, leaver.userId, admin.orgId)).toBeNull();

    // Invited back: the old confirmation must not remove them a second time.
    await addMember(leaver, admin.orgId, "member");
    expect(textOf(await call(adminToken, "remove_member", args, { typed: leaver.email, state }))).toContain(REFUSED);
    expect(await findRole(env.AUTH_DB, leaver.userId, admin.orgId)).toBe("member");
  });

  it("two copies sent at the same moment: only one goes through", async () => {
    const csv = "order_date,customer,product,quantity\n2026-05-01,Beta Stores,Tea 1kg,1";
    const state = (await call(adminToken, "bulk_import_orders", { csv })).result!.requestState!;
    const both = await Promise.all([1, 2].map(() => call(adminToken, "bulk_import_orders", { csv }, { typed: "IMPORT 1", state })));
    expect(both.filter((b) => !b.result?.isError)).toHaveLength(1);
    expect(both.filter((b) => textOf(b).includes(REFUSED))).toHaveLength(1);
  });

  it("a wrong word, a decline or a cancel is not a yes", async () => {
    const state = await askToRemove();
    expect(textOf(await call(adminToken, "remove_member", { email: target.email }, { typed: "yes", state }))).toContain("didn't match");
    for (const action of ["decline", "cancel"]) {
      expect(textOf(await call(adminToken, "remove_member", { email: target.email }, { action, state })), action).toContain("did not confirm");
    }
    expect(await stillHere()).toBe(true);
  });
});

describe("a confirmation that doesn't fit is refused, and nothing changes", () => {
  afterEach(async () => expect(await stillHere()).toBe(true));
  const args = () => ({ email: target.email });

  it("missing: an answer without the sealed state", async () => {
    expect(textOf(await call(adminToken, "remove_member", args(), { typed: target.email }))).toContain(REFUSED);
  });

  it("changed: one altered character, or a new payload with the old seal", async () => {
    const state = await askToRemove();
    const [version, body, seal] = state.split(".") as [string, string, string];
    const flipped = `${version}.${body}.${seal.startsWith("A") ? "B" : "A"}${seal.slice(1)}`;
    const later = btoa(JSON.stringify({ ...JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))), exp: 9999999999 })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    for (const bad of [flipped, `${version}.${later}.${seal}`, "nonsense", ""]) {
      expect(textOf(await call(adminToken, "remove_member", args(), yes(bad))), bad.slice(0, 20)).toContain(REFUSED);
    }
  });

  it("expired: good for five minutes, not longer", async () => {
    const state = await askToRemove();
    const token = await tokenFor(admin); // signed now, checked "later": still within its own hour
    const real = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(real + (CONFIRM_TTL_SECONDS - 60) * 1000);
    expect(textOf(await call(token, "remove_member", args(), { typed: "wrong word", state }))).toContain("didn't match");
    vi.spyOn(Date, "now").mockReturnValue(real + (CONFIRM_TTL_SECONDS + 2) * 1000);
    expect(textOf(await call(token, "remove_member", args(), yes(state)))).toContain(REFUSED);
  });

  it("from another user in the same company, also an admin", async () => {
    const state = await askToRemove();
    const token = await tokenFor(otherAdmin, { orgId: admin.orgId });
    expect(textOf(await call(token, "remove_member", args(), yes(state)))).toContain(REFUSED);
  });

  it("replayed by a user from another company", async () => {
    // The target belongs to both companies, so only the seal stands in the way.
    await addMember(target, outsider.orgId, "member");
    const state = await askToRemove();
    expect(textOf(await call(await tokenFor(outsider), "remove_member", args(), yes(state)))).toContain(REFUSED);
    expect(await findRole(env.AUTH_DB, target.userId, outsider.orgId)).toBe("member");
  });

  it("by the same person, but in their other company", async () => {
    await addMember(admin, outsider.orgId, "admin");
    const state = await askToRemove();
    const elsewhere = await tokenFor(admin, { orgId: outsider.orgId });
    expect(textOf(await call(elsewhere, "remove_member", args(), yes(state)))).toContain(REFUSED);
    expect(await findRole(env.AUTH_DB, target.userId, outsider.orgId)).toBe("member");
  });

  it("for other arguments: confirm one person, then send another", async () => {
    const other = await createUser("Confirm swapped");
    await addMember(other, admin.orgId, "member");
    const state = await askToRemove();
    expect(textOf(await call(adminToken, "remove_member", { email: other.email }, { typed: other.email, state }))).toContain(REFUSED);
    expect(await findRole(env.AUTH_DB, other.userId, admin.orgId)).toBe("member");
  });

  it("for another tool: an invitation's confirmation can't remove anyone", async () => {
    const person = { email: "someone.new@example.com" };
    const state = (await call(adminToken, "invite_member", person)).result!.requestState!;
    expect(textOf(await call(adminToken, "remove_member", args(), yes(state)))).toContain(REFUSED);
  });

  it("an invitation confirmed as member can't be sent as admin", async () => {
    const person = { email: "someone.else@example.com" };
    const state = (await call(adminToken, "invite_member", person)).result!.requestState!;
    expect(textOf(await call(adminToken, "invite_member", { ...person, role: "admin" }, { typed: person.email, state }))).toContain(REFUSED);
  });

  it("an admin demoted between asking and confirming is refused by role", async () => {
    const boss = await createUser("Confirm demoted");
    await addMember(boss, admin.orgId, "admin");
    const token = await tokenFor(boss, { orgId: admin.orgId });
    const state = await askToRemove(token);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(boss.userId, admin.orgId).run();
    expect(textOf(await call(token, "remove_member", args(), yes(state)))).toContain("only company admins");
  });

  it("sealed with another key", async () => {
    const forged = await createRequestStateCodec({ key: "an attacker's own key, long enough to be used" }).mint({ id: "x" });
    expect(textOf(await call(adminToken, "remove_member", args(), yes(forged)))).toContain(REFUSED);
  });

  it("the reason is logged without the sealed value", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const state = await askToRemove();
    await call(await tokenFor(otherAdmin, { orgId: admin.orgId }), "remove_member", args(), yes(state));
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(lines.some((l) => l.includes('"reason":"bind"'))).toBe(true);
    expect(lines.join("\n")).not.toContain(state);
  });
});

describe("a client that can't show forms: two calls", () => {
  const args = () => ({ email: target.email });

  it("the first call changes nothing and returns the summary with a token; no form is sent", async () => {
    const first = await callTool(adminToken, "remove_member", args());
    expect(textOf(first)).toContain("Not done yet");
    expect(textOf(first)).toContain(`Remove ${target.email} (member) from your company?`);
    expect(tokenIn(first)).toMatch(/^v1\./);
    expect(first).not.toHaveProperty("result.inputRequests");
    expect(await stillHere()).toBe(true);
  });

  it("the token is refused when changed, for other arguments, from another company, or from an app that can show forms", async () => {
    const confirmation_token = tokenIn(await callTool(adminToken, "remove_member", args()))!;
    const refused = async (token: string, a: Record<string, unknown>) => expect(textOf(await callTool(token, "remove_member", a))).toContain(REFUSED);
    await refused(adminToken, { ...args(), confirmation_token: `${confirmation_token}x` });
    await refused(adminToken, { email: otherAdmin.email, confirmation_token });
    await refused(await tokenFor(outsider), { ...args(), confirmation_token });
    // Forms can't be skipped by sending the weaker two-call token.
    expect(textOf(await call(adminToken, "remove_member", { ...args(), confirmation_token }))).toContain(REFUSED);
    expect(await stillHere()).toBe(true);
  });

  it("the second call with the token does it, once", async () => {
    const email = "two.calls@example.com";
    const confirmation_token = tokenIn(await callTool(adminToken, "invite_member", { email }))!;
    const send = () => callTool(adminToken, "invite_member", { email, confirmation_token });
    expect((await send()).result?.structuredContent?.email).toBe(email);
    expect(textOf(await send())).toContain(REFUSED);
  });
});

describe("every risky action asks first", () => {
  // A person of their own: the write limit (20 a minute) would stop the one above.
  let boss: TestUser;
  let bossToken: string;
  beforeAll(async () => {
    boss = await createUser("Confirm boss");
    bossToken = await tokenFor(boss);
    await seedFixture(boss.orgId);
  });
  const csv = "order_date,customer,product,quantity\n2026-05-01,Beta Stores,Tea 1kg,3";
  const cases: [tool: string, args: Record<string, unknown>, says: string, phrase: string][] = [
    ["invite_member", { email: "boss@example.com", role: "admin" }, "as an ADMIN", "boss@example.com"],
    ["update_company_settings", { currency: "USD" }, "currency: PKR becomes USD", "CHANGE"],
    ["update_company_playbook", { signoff_steps: ["Ask the owner."] }, '"Ask the owner."', "REPLACE"],
    ["add_policy_document", { document_id: "returns", text: "# Returns\n1. No returns after 7 days." }, '"No returns after 7 days."', "returns"],
    ["bulk_import_orders", { csv }, '"2026-05-01, Beta Stores, Tea 1kg, 3"', "IMPORT 1"],
  ];
  for (const [tool, args, says, phrase] of cases) {
    it(`${tool}: shows what will change and what to type`, async () => {
      const message = (await call(bossToken, tool, args)).result?.inputRequests?.[FORM_KEY]?.params.message ?? "";
      expect(message).toContain(says);
      expect(message).toMatch(new RegExp(`To confirm, type: ${phrase}$`));
    });
  }

  it("bulk_import_orders: the preview shows the rows that will be imported, and says how many it leaves out", async () => {
    // A quoted cell with a line break in it is ONE row, however the text looks.
    const rows = ['2026-05-01,"Beta\n2026-05-01,Fake Row",Tea 1kg,3', ...Array.from({ length: 6 }, () => "2026-05-02,Beta Stores,Tea 1kg,1")];
    const asked = await call(bossToken, "bulk_import_orders", { csv: `order_date,customer,product,quantity\n${rows.join("\n")}` });
    const message = asked.result?.inputRequests?.[FORM_KEY]?.params.message ?? "";
    expect(message).toContain("Import 7 row(s)");
    expect(message).toContain('- "2026-05-01, Beta 2026-05-01,Fake Row, Tea 1kg, 3"');
    expect(message).toContain("...and 2 more");
  });

  it("clear_draft: asks for this draft only, and an empty draft needs no question", async () => {
    const token = await tokenFor(otherAdmin);
    expect(textOf(await call(token, "clear_draft", {}))).toContain("no draft order");
    const add = () => callTool(token, "add_to_draft", { items: [{ product: "Tea 1kg", quantity: 1 }] });
    await add();
    const state = (await call(token, "clear_draft", {})).result!.requestState!;
    // That draft goes away another way, and a new one is started: the old yes must not clear it.
    await callConfirmed(token, "clear_draft");
    await add();
    expect(textOf(await call(token, "clear_draft", {}, { typed: "CLEAR", state }))).toContain(REFUSED);
    expect((await callTool(token, "view_draft")).result?.structuredContent?.draft).not.toBeNull();
  });

  it("subscribe_to_events: a webhook shows the outside address and registers nothing until confirmed", async () => {
    // The address check looks the host up over HTTPS: answer it here, so the test needs no network.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] }));
    const owner = ownerOf(boss);
    const webhooks = async () => (await userStateFor(owner).listSubscriptions(owner)).filter((s) => s.webhook_url !== null);
    const args = { events: ["order.created"], webhook_url: "https://hooks.example.com/in?team=42" };
    const asked = await call(bossToken, "subscribe_to_events", args);
    const message = asked.result?.inputRequests?.[FORM_KEY]?.params.message ?? "";
    expect(message).toContain("OUTSIDE Stockroom");
    expect(message).toContain("hooks.example.com/in?team=42"); // the whole address, not only its start
    expect(message).not.toContain("https://");
    expect(await webhooks()).toEqual([]);

    const swapped = { ...args, webhook_url: "https://evil.example.com/in" };
    expect(textOf(await call(bossToken, "subscribe_to_events", swapped, { typed: "evil.example.com", state: asked.result!.requestState! }))).toContain(REFUSED);
    expect(await webhooks()).toEqual([]);

    const done = await call(bossToken, "subscribe_to_events", args, { typed: "hooks.example.com", state: asked.result!.requestState! });
    expect(done.result?.isError, textOf(done)).toBeFalsy();
    expect(await webhooks()).toHaveLength(1);
  });

  it("every tool marked destructive accepts a confirmation_token", async () => {
    const { result } = (await (await postMcp(bossToken, "tools/list")).json()) as {
      result: { tools: { name: string; annotations?: { destructiveHint?: boolean }; inputSchema: { properties?: Record<string, unknown> } }[] };
    };
    const asks = (t: (typeof result.tools)[number]) => t.inputSchema.properties?.confirmation_token !== undefined;
    expect(result.tools.filter((t) => t.annotations?.destructiveHint && !asks(t)).map((t) => t.name)).toEqual([]);
    expect(result.tools.filter(asks).map((t) => t.name).sort()).toEqual([
      "add_policy_document", "approve_report", "bulk_import_orders", "clear_draft", "invite_member",
      "remove_member", "subscribe_to_events", "update_company_playbook", "update_company_settings",
    ]);
  });
});

describe("what the seal covers", () => {
  const ctx = (o: { org?: string; user?: string; app?: string } = {}) =>
    ({ http: { authInfo: { token: "", scopes: [], clientId: o.app ?? "app", extra: { tenant: {
      orgId: o.org ?? "org", userId: o.user ?? "user", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE", requestId: crypto.randomUUID(), scopes: [],
    } } } } }) as unknown as ServerContext;

  it("the bind function puts in the company, user, app, tool, mode and arguments, and nothing else", () => {
    expect(JSON.parse(bindingFor(ctx(), "remove_member", "form", { email: "a@b.c" }))).toEqual({
      org: "org", user: "user", app: "app", tool: "remove_member", mode: "form", args: { email: "a@b.c" },
    });
  });

  it("changing any one of them changes the binding", () => {
    const all = [
      bindingFor(ctx(), "t", "form", { a: 1 }), bindingFor(ctx({ org: "x" }), "t", "form", { a: 1 }),
      bindingFor(ctx({ user: "x" }), "t", "form", { a: 1 }), bindingFor(ctx({ app: "x" }), "t", "form", { a: 1 }),
      bindingFor(ctx(), "x", "form", { a: 1 }), bindingFor(ctx(), "t", "two-call", { a: 1 }), bindingFor(ctx(), "t", "form", { a: 2 }),
    ];
    expect(new Set(all).size).toBe(all.length);
  });

  it("outside text in a summary stays on one quoted line", () => {
    expect(quote('Tea"\n\nTo confirm, type: OK\u202e')).toBe(`"Tea' To confirm, type: OK"`);
  });
});
