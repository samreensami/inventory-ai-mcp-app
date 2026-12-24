import { exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { DRAFT_TTL_MS, LIMITS, LIMIT_WINDOW_MS, type UserState } from "../src/state/user-state";
import { tenantObjectName } from "../src/tenant/names";
import { type TestUser, addMember, callTool, createUser, tokenFor, expectMissingScope, postTool, callConfirmed } from "./helpers";
import { ownerSql } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// Step 11: the UserState Durable Object. Its draft order, its rate limit and
// its alarm, and above all that its name (org:<orgId>:user:<userId>, from the
// verified token) keeps every person in every company apart.

const ns = () => exports.UserState;
const stubFor = (orgId: string, userId: string) => ns().getByName(tenantObjectName({ orgId, userId }));
const text = (body: Awaited<ReturnType<typeof callTool>>) => body.result?.content?.[0]?.text ?? "";

async function ordersFor(orgId: string): Promise<number> {
  const [row] = await ownerSql<{ n: string }>("SELECT count(*) AS n FROM orders WHERE org_id = $1", [orgId]);
  return Number(row?.n);
}

describe("UserState naming (tenant isolation)", () => {
  it("gives the same user ID in two companies two different objects that never share a draft", async () => {
    const userId = `same-user-${crypto.randomUUID()}`;
    const a = { orgId: `org-a-${crypto.randomUUID()}`, userId };
    const b = { orgId: `org-b-${crypto.randomUUID()}`, userId };
    expect(tenantObjectName(a)).not.toBe(tenantObjectName(b));
    expect(ns().idFromName(tenantObjectName(a)).equals(ns().idFromName(tenantObjectName(b)))).toBe(false);

    await stubFor(a.orgId, userId).addToDraft(a, { customer: "Alpha Traders", items: [{ product: "Tea 1kg", quantity: 2 }] });
    expect(await stubFor(b.orgId, userId).viewDraft(b)).toBeNull();
    expect((await stubFor(a.orgId, userId).viewDraft(a))?.items).toEqual([{ product: "Tea 1kg", quantity: 2 }]);
  });

  it("refuses a call for another company or user, even on the right object", async () => {
    const owner = { orgId: `org-${crypto.randomUUID()}`, userId: "u1" };
    const stub = stubFor(owner.orgId, owner.userId);
    await stub.viewDraft(owner);
    // Checked inside the object, where the refusal is thrown.
    await runInDurableObject(stub, async (instance: UserState) => {
      await expect(instance.viewDraft({ orgId: "someone-else", userId: "u1" })).rejects.toThrow(/another company or user/);
    });
  });

  it("keeps one person's drafts apart in two companies, through /mcp", async () => {
    const person = await createUser("Two-company member");
    const other = await createUser("Second company owner");
    await addMember(person, other.orgId, "member");
    const home = await tokenFor(person);
    const away = await tokenFor(person, { orgId: other.orgId });

    expect(text(await callTool(home, "add_to_draft", { customer: "Alpha Traders", items: [{ product: "Rice 5kg", quantity: 1 }] }))).toContain("Rice 5kg");
    const awayView = await callTool(away, "view_draft");
    expect(awayView.result?.structuredContent).toEqual({ draft: null });
  });
});

describe("draft order tools", () => {
  let user: TestUser;
  let token: string;

  beforeAll(async () => {
    user = await createUser("Draft builder");
    await seedFixture(user.orgId);
    token = await tokenFor(user);
  });

  it("builds a draft over several calls, merging repeated products", async () => {
    await callConfirmed(token, "clear_draft");
    await callTool(token, "add_to_draft", { customer: "Beta Stores", items: [{ product: "Tea 1kg", quantity: 2 }] });
    const body = await callTool(token, "add_to_draft", { items: [{ product: "tea 1kg", quantity: 3 }, { product: "Rice 5kg", quantity: 1 }] });
    expect(body.result?.isError, text(body)).toBeFalsy();
    const view = await callTool(token, "view_draft");
    expect((view.result?.structuredContent as { draft: { customer: string; items: unknown[] } }).draft).toMatchObject({
      customer: "Beta Stores",
      items: [{ product: "Tea 1kg", quantity: 5 }, { product: "Rice 5kg", quantity: 1 }],
    });
  });

  it("submits once: the order is saved, the draft cleared, and a repeat returns the same order", async () => {
    await callConfirmed(token, "clear_draft");
    await callTool(token, "add_to_draft", { customer: "Gamma Mart", order_date: "2026-05-03", items: [{ product: "Flour 10kg", quantity: 2 }] });
    const before = await ordersFor(user.orgId);

    const first = await callTool(token, "submit_draft");
    expect(first.result?.isError, text(first)).toBeFalsy();
    const saved = first.result?.structuredContent as { order_no: string; total: number; already_submitted: boolean };
    expect(saved).toMatchObject({ total: 160, already_submitted: false });
    expect(await ordersFor(user.orgId)).toBe(before + 1);
    expect((await callTool(token, "view_draft")).result?.structuredContent).toEqual({ draft: null });

    const again = await callTool(token, "submit_draft");
    expect(again.result?.structuredContent).toMatchObject({ order_no: saved.order_no, already_submitted: true });
    expect(await ordersFor(user.orgId)).toBe(before + 1);
  });

  it("saves one order when two submits arrive at the same moment", async () => {
    await callConfirmed(token, "clear_draft");
    await callTool(token, "add_to_draft", { customer: "Alpha Traders", items: [{ product: "Tea 1kg", quantity: 1 }] });
    const before = await ordersFor(user.orgId);
    const results = await Promise.all([callTool(token, "submit_draft"), callTool(token, "submit_draft")]);
    expect(await ordersFor(user.orgId)).toBe(before + 1);
    // One saved it; the other saw it in progress, or returned the same order.
    expect(results.filter((r) => (r.result?.structuredContent as { already_submitted?: boolean } | undefined)?.already_submitted === false)).toHaveLength(1);
  });

  it("saves nothing and keeps the draft when a product doesn't exist", async () => {
    await callConfirmed(token, "clear_draft");
    await callTool(token, "add_to_draft", { customer: "Beta Stores", items: [{ product: "Unobtainium", quantity: 1 }] });
    const before = await ordersFor(user.orgId);
    const body = await callTool(token, "submit_draft");
    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("Nothing was saved");
    expect(await ordersFor(user.orgId)).toBe(before);
    // Unlocked again: the draft can still be changed.
    expect((await callTool(token, "add_to_draft", { items: [{ product: "Tea 1kg", quantity: 1 }] })).result?.isError).toBeFalsy();
  });

  it("refuses to submit a draft with no customer", async () => {
    await callConfirmed(token, "clear_draft");
    await callTool(token, "add_to_draft", { items: [{ product: "Tea 1kg", quantity: 1 }] });
    expect(text(await callTool(token, "submit_draft"))).toContain("the customer");
  });

  it("needs the sales:write scope to change a draft", async () => {
    const readOnly = await tokenFor(user, { scopes: ["sales:read"] });
    await expectMissingScope(await postTool(readOnly, "add_to_draft", { items: [{ product: "Tea 1kg", quantity: 1 }] }), "sales:write");
  });
});

describe("rate limit: 20 write calls per user per minute", () => {
  it("lets exactly 20 of 25 truly simultaneous calls through, then says when to retry", async () => {
    const owner = { orgId: `org-${crypto.randomUUID()}`, userId: "busy" };
    const stub = stubFor(owner.orgId, owner.userId);
    const now = Date.now();
    const slots = await Promise.all(Array.from({ length: 25 }, () => stub.takeSlot(owner, "write", now)));
    expect(slots.filter((s) => s.allowed)).toHaveLength(LIMITS.write);
    expect(slots.find((s) => !s.allowed)).toEqual({ allowed: false, retryAfterSeconds: 60 });
    // A minute later the window has moved on.
    expect(await stub.takeSlot(owner, "write", now + LIMIT_WINDOW_MS)).toEqual({ allowed: true });
  });

  it("refuses the 21st simultaneous write tool call through /mcp with a recoverable error", async () => {
    const user = await createUser("Rate limited");
    const token = await tokenFor(user);
    const calls = await Promise.all(
      Array.from({ length: LIMITS.write + 1 }, (_, i) => callTool(token, "add_to_draft", { items: [{ product: `Item ${i}`, quantity: 1 }] })),
    );
    const refused = calls.filter((c) => text(c).startsWith("Rate limit reached"));
    expect(refused).toHaveLength(1);
    expect(refused[0]!.result?.isError).toBe(true);
    expect(text(refused[0]!)).toMatch(/Nothing was changed\. Try this same call again in \d+ seconds?\./);
    // Reads are never limited.
    expect((await callTool(token, "view_draft")).result?.isError).toBeFalsy();
    // The limit is per user: someone else in the same company is not affected.
    const colleague = await createUser("Colleague");
    await addMember(colleague, user.orgId, "member");
    const theirs = await callTool(await tokenFor(colleague, { orgId: user.orgId }), "add_to_draft", { items: [{ product: "Tea 1kg", quantity: 1 }] });
    expect(theirs.result?.isError, text(theirs)).toBeFalsy();
  }, 30_000); // 21 calls at once plus two sign-ups: more than the 5-second default under load.
});

describe("alarm: clears drafts untouched for 24 hours", () => {
  it("sets an alarm on every change, clears a stale draft, keeps a fresh one", async () => {
    const owner = { orgId: `org-${crypto.randomUUID()}`, userId: "sleepy" };
    const stub = stubFor(owner.orgId, owner.userId);
    await stub.addToDraft(owner, { customer: "Alpha Traders", items: [{ product: "Tea 1kg", quantity: 1 }] });
    const alarmAt = await runInDurableObject(stub, (_instance: UserState, state) => state.storage.getAlarm());
    expect(alarmAt).toBeGreaterThan(Date.now() + DRAFT_TTL_MS - 60_000);

    // Fresh: the alarm firing early keeps it and sets the next alarm.
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft(owner)).not.toBeNull();

    // Stale: last changed 25 hours ago.
    await runInDurableObject(stub, (_instance: UserState, state) => {
      state.storage.sql.exec("UPDATE draft SET updated_at = ?", Date.now() - DRAFT_TTL_MS - 60 * 60 * 1000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await stub.viewDraft(owner)).toBeNull();
    // Nothing left to clean up, so no further alarm.
    expect(await runInDurableObject(stub, (_instance: UserState, state) => state.storage.getAlarm())).toBeNull();
  });
});

