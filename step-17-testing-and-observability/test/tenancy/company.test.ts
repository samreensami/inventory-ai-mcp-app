import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { BASE_URL, type TestUser, addMember, callTool, createUser, postTool, tokenFor, expectMissingScope, callConfirmed } from "../helpers";
import { ownerSql } from "../owner-db";

// Instruction 5: company settings, members, invitations and switching. The
// company always comes from the tenant context; these tests try to make a
// tool reach another company through its input, the cache or the
// invitation link, and every attempt must fail.

const configKv = (env as unknown as { CONFIG: KVNamespace }).CONFIG;
const DEFAULTS = { currency: "PKR", fiscal_year_start_month: 7, sales_threshold: 0, monthly_sales_target: 0 };
const PASSWORD = "correct-horse-battery"; // test/helpers.ts createUser's throwaway password

const settingsOf = (body: { result?: { structuredContent?: Record<string, unknown> } }) => body.result?.structuredContent?.settings;
const textOf = (body: { result?: { content?: { text: string }[] } }) => body.result?.content?.[0]?.text ?? "";

let nextIp = 1;

/**
 * A browser session cookie for `user`, from the real sign-in endpoint. Each
 * call comes from its own address (TEST-NET-3, 203.0.113.0/24, reserved for
 * examples): Better Auth's sign-in rate limit counts per IP address, and the
 * tests sign in faster than any person would. The limit itself stays on.
 */
async function signIn(user: TestUser): Promise<string> {
  const ip = `203.0.113.${nextIp++}`;
  const response = await exports.default.fetch(
    new Request(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL, "x-forwarded-for": ip, "cf-connecting-ip": ip },
      body: JSON.stringify({ email: user.email, password: PASSWORD }),
    }),
  );
  expect(response.status).toBe(200);
  return (response.headers.get("set-cookie") ?? "").split(",").map((c) => c.split(";")[0]!.trim()).join("; ");
}

/** What a person's browser does when they click Accept on the invitation page. */
function acceptAs(cookie: string, invitationId: string): Promise<Response> {
  return exports.default.fetch(
    new Request(`${BASE_URL}/api/auth/organization/accept-invitation`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL, cookie },
      body: JSON.stringify({ invitationId }),
    }),
  );
}

async function markEmailVerified(user: TestUser): Promise<void> {
  await env.AUTH_DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(user.userId).run();
}

function invitationIdFrom(body: { result?: { structuredContent?: Record<string, unknown> } }): string {
  const url = new URL(String(body.result?.structuredContent?.accept_url));
  expect(url.pathname).toBe("/accept-invitation");
  return url.searchParams.get("id")!;
}

describe("company settings", () => {
  let admin: TestUser;
  let member: TestUser;
  let other: TestUser;

  beforeAll(async () => {
    admin = await createUser("Settings admin");
    member = await createUser("Settings member");
    other = await createUser("Other company");
    await addMember(member, admin.orgId, "member");
  });

  it("a new company has the defaults, readable by any member", async () => {
    const body = await callTool(await tokenFor(member, { orgId: admin.orgId }), "get_company_settings");
    expect(body.result?.isError).toBeFalsy();
    expect(settingsOf(body)).toEqual(DEFAULTS);
  });

  it("an admin changes some settings; the rest stay; the change is stored in Neon with who made it", async () => {
    const body = await callConfirmed(await tokenFor(admin), "update_company_settings", { currency: "usd", sales_threshold: 50000 });
    expect(body.result?.isError, textOf(body)).toBeFalsy();
    expect(settingsOf(body)).toEqual({ currency: "USD", fiscal_year_start_month: 7, sales_threshold: 50000, monthly_sales_target: 0 });
    expect(await ownerSql(`SELECT currency, updated_by FROM company_settings WHERE org_id = $1`, [admin.orgId])).toEqual([
      { currency: "USD", updated_by: admin.userId },
    ]);
    expect(settingsOf(await callTool(await tokenFor(member, { orgId: admin.orgId }), "get_company_settings"))).toMatchObject({
      currency: "USD",
    });
  });

  it("a member can't change settings (403), and nothing changes", async () => {
    const body = await callConfirmed(await tokenFor(member, { orgId: admin.orgId }), "update_company_settings", { currency: "EUR" });
    expect(body.result?.isError).toBe(true);
    expect(textOf(body)).toContain("Forbidden (403)");
    expect(settingsOf(await callTool(await tokenFor(admin), "get_company_settings"))).toMatchObject({ currency: "USD" });
  });

  it("an admin without the company:admin scope can't change settings", async () => {
    const readOnly = await tokenFor(admin, { scopes: ["sales:read"] });
    await expectMissingScope(await postTool(readOnly, "update_company_settings", { currency: "EUR" }), "company:admin");
  });

  it("refuses bad values, and a call that changes nothing", async () => {
    const token = await tokenFor(admin);
    for (const args of [{}, { currency: "RUPEES" }, { fiscal_year_start_month: 13 }, { sales_threshold: -1 }]) {
      expect((await callConfirmed(token, "update_company_settings", args)).result?.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it("caches under the company's own key, and an update clears the cache", async () => {
    const key = `org:${admin.orgId}:settings`;
    await callTool(await tokenFor(admin), "get_company_settings");
    expect(await configKv.get(key, "json")).toMatchObject({ currency: "USD" });
    await callConfirmed(await tokenFor(admin), "update_company_settings", { fiscal_year_start_month: 1 });
    expect(await configKv.get(key)).toBeNull();
    expect(settingsOf(await callTool(await tokenFor(admin), "get_company_settings"))).toMatchObject({ fiscal_year_start_month: 1 });
  });

  it("ignores a broken cache entry and reads the database instead", async () => {
    await configKv.put(`org:${admin.orgId}:settings`, JSON.stringify({ currency: "XXXX" }));
    expect(settingsOf(await callTool(await tokenFor(admin), "get_company_settings"))).toMatchObject({ currency: "USD" });
  });

  it("another company's settings and cache are untouched by all of this", async () => {
    expect(settingsOf(await callTool(await tokenFor(other), "get_company_settings"))).toEqual(DEFAULTS);
    expect(await ownerSql(`SELECT 1 FROM company_settings WHERE org_id = $1`, [other.orgId])).toEqual([]);
    expect(await configKv.get(`org:${other.orgId}:settings`, "json")).toEqual(DEFAULTS);
  });

  it("an enterprise company's settings live in its own database", async () => {
    const northwind = await createUser("Northwind settings");
    await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = 'HYPERDRIVE_TENANT_NORTHWIND' WHERE org_id = $1`, [
      northwind.orgId,
    ]);
    const body = await callConfirmed(await tokenFor(northwind), "update_company_settings", { currency: "AED" });
    expect(body.result?.isError, textOf(body)).toBeFalsy();
    expect(await ownerSql(`SELECT currency FROM company_settings WHERE org_id = $1`, [northwind.orgId], "northwind")).toEqual([
      { currency: "AED" },
    ]);
    expect(await ownerSql(`SELECT 1 FROM company_settings WHERE org_id = $1`, [northwind.orgId])).toEqual([]);
  });
});

describe("list_my_companies", () => {
  it("lists the caller's own companies, marks this connection's, and says to reconnect to switch", async () => {
    const person = await createUser("Two companies");
    const employer = await createUser("Employer");
    const stranger = await createUser("Stranger");
    await addMember(person, employer.orgId, "member");

    const body = await callTool(await tokenFor(person, { orgId: employer.orgId }), "list_my_companies");
    const companies = body.result?.structuredContent?.companies as { name: string; role: string; current: boolean }[];
    expect(companies).toHaveLength(2);
    expect(companies.filter((c) => c.current)).toEqual([{ name: "Employer's company", role: "member", current: true }]);
    expect(textOf(body)).toMatch(/reconnect/i);
    // No company IDs (nothing to paste into another call), and nothing of a company the person isn't in.
    const text = JSON.stringify(body);
    for (const leak of [person.orgId, employer.orgId, stranger.orgId, "Stranger's company"]) expect(text).not.toContain(leak);
  });
});

describe("invitations", () => {
  let admin: TestUser;
  let member: TestUser;

  beforeAll(async () => {
    admin = await createUser("Inviting admin");
    member = await createUser("Plain member");
    await addMember(member, admin.orgId, "member");
  });

  it("an admin gets a link; inviting the same address again returns the same link", async () => {
    const first = await callConfirmed(await tokenFor(admin), "invite_member", { email: "New.Person@Example.com" });
    expect(first.result?.isError, textOf(first)).toBeFalsy();
    expect(first.result?.structuredContent).toMatchObject({ email: "new.person@example.com", role: "member", already_invited: false });
    expect(textOf(first)).toContain("sends no email");
    const again = await callConfirmed(await tokenFor(admin), "invite_member", { email: "new.person@example.com" });
    expect(again.result?.structuredContent).toMatchObject({ already_invited: true, accept_url: first.result?.structuredContent?.accept_url });
  });

  it("a member can't invite (403), and nothing is created", async () => {
    const body = await callConfirmed(await tokenFor(member, { orgId: admin.orgId }), "invite_member", { email: "x@example.com" });
    expect(textOf(body)).toContain("Forbidden (403)");
    expect((await env.AUTH_DB.prepare(`SELECT 1 FROM "invitation" WHERE "email" = 'x@example.com'`).all()).results).toEqual([]);
  });

  it("refuses to invite someone who is already a member", async () => {
    const body = await callConfirmed(await tokenFor(admin), "invite_member", { email: member.email });
    expect(body.result?.isError).toBe(true);
    expect(textOf(body)).toContain("already a member");
  });

  it("only the invited person, signed in with a VERIFIED email, can accept; then they're in", async () => {
    const invitee = await createUser("Invitee");
    const wrongPerson = await createUser("Someone else");
    await markEmailVerified(wrongPerson);
    const id = invitationIdFrom(await callConfirmed(await tokenFor(admin), "invite_member", { email: invitee.email }));

    // Someone else, even verified, is refused.
    expect((await acceptAs(await signIn(wrongPerson), id)).status).toBe(403);
    // The right address but not verified: refused, because the link travelled by hand.
    const inviteeCookie = await signIn(invitee);
    expect((await acceptAs(inviteeCookie, id)).status).toBe(403);
    expect((await postTool(await tokenFor(invitee, { orgId: admin.orgId }), "list_orders", {})).status).toBe(401);

    await markEmailVerified(invitee);
    expect((await acceptAs(inviteeCookie, id)).status).toBe(200);
    const body = await callTool(await tokenFor(invitee, { orgId: admin.orgId }), "list_company_members");
    // A plain member now: in the company, but not allowed the admin tool.
    expect(textOf(body)).toContain("Forbidden (403)");
    // And the link can't be used twice.
    expect((await acceptAs(inviteeCookie, id)).status).not.toBe(200);
  });

  it("the invitation page asks a stranger to sign in, and shows the company only to the invited person", async () => {
    const invitee = await createUser("Page invitee");
    await markEmailVerified(invitee);
    const id = invitationIdFrom(await callConfirmed(await tokenFor(admin), "invite_member", { email: invitee.email }));
    const url = `${BASE_URL}/accept-invitation?id=${id}`;

    const anonymous = await (await exports.default.fetch(new Request(url))).text();
    expect(anonymous).toContain("Sign in to accept your invitation");
    expect(anonymous).not.toContain("Inviting admin");

    const someoneElse = await createUser("Nosy");
    const forNosy = await (await exports.default.fetch(new Request(url, { headers: { cookie: await signIn(someoneElse) } }))).text();
    expect(forNosy).toContain("Can't open this invitation");
    expect(forNosy).not.toContain("Inviting admin");

    const forInvitee = await exports.default.fetch(new Request(url, { headers: { cookie: await signIn(invitee) } }));
    expect(await forInvitee.text()).toContain("Join Inviting admin");
    expect(forInvitee.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });
});

describe("remove_member", () => {
  it("an admin removes a member, who is refused on their very next call", async () => {
    const admin = await createUser("Removing admin");
    const leaver = await createUser("Leaver");
    await addMember(leaver, admin.orgId, "member");
    const leaverToken = await tokenFor(leaver, { orgId: admin.orgId });
    expect((await postTool(leaverToken, "list_orders", {})).status).toBe(200);

    const body = await callConfirmed(await tokenFor(admin), "remove_member", { email: leaver.email });
    expect(body.result?.isError, textOf(body)).toBeFalsy();
    expect((await postTool(leaverToken, "list_orders", {})).status).toBe(401);
    // Their own account and personal company are untouched.
    expect((await postTool(await tokenFor(leaver), "list_orders", {})).status).toBe(200);
  });

  it("can't remove yourself", async () => {
    const admin = await createUser("Lonely admin");
    const body = await callConfirmed(await tokenFor(admin), "remove_member", { email: admin.email });
    expect(textOf(body)).toContain("can't remove yourself");
  });

  it("can't touch another company's member, and says the same as for a stranger", async () => {
    const admin = await createUser("Admin A");
    const elsewhere = await createUser("Member of B only");
    const forElsewhere = await callConfirmed(await tokenFor(admin), "remove_member", { email: elsewhere.email });
    const forNobody = await callConfirmed(await tokenFor(admin), "remove_member", { email: "no-such-person@example.com" });
    expect(forElsewhere.result?.isError).toBe(true);
    expect(textOf(forElsewhere).replace(elsewhere.email, "X")).toBe(textOf(forNobody).replace("no-such-person@example.com", "X"));
    // They are still in their own company.
    expect((await postTool(await tokenFor(elsewhere), "list_orders", {})).status).toBe(200);
  });

  it("a member can't remove anyone (403)", async () => {
    const admin = await createUser("Admin");
    const member = await createUser("Member");
    const target = await createUser("Target");
    await addMember(member, admin.orgId, "member");
    await addMember(target, admin.orgId, "member");
    const body = await callConfirmed(await tokenFor(member, { orgId: admin.orgId }), "remove_member", { email: target.email });
    expect(textOf(body)).toContain("Forbidden (403)");
    expect((await postTool(await tokenFor(target, { orgId: admin.orgId }), "list_orders", {})).status).toBe(200);
  });
});
