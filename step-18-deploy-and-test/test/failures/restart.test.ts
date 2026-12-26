import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { userStateFor } from "../../src/state/client";
import { LIMITS, type UserState } from "../../src/state/user-state";
import { callTool, createUser, tokenFor } from "../helpers";

// Step 17, integration group 7: Cloudflare may stop a Durable Object at any
// moment and start it again later. Whatever was only in memory is gone, so a
// limit or a used confirmation kept there would quietly reset.

const newOwner = () => ({ orgId: `org-${crypto.randomUUID()}`, userId: "restarted" });

/** Stops the person's object. Leaves a mark in its memory first, to prove it really restarted. */
async function restart(owner: { orgId: string; userId: string }) {
  type Marked = UserState & { mark?: string };
  const stub = userStateFor(owner);
  await runInDurableObject(stub, (instance: UserState) => void ((instance as Marked).mark = "in memory"));
  await evictDurableObject(stub);
  const mark = await runInDurableObject(userStateFor(owner), (instance: UserState) => (instance as Marked).mark ?? null);
  expect(mark, "the object should have restarted").toBeNull();
}

describe("after a restart", () => {
  it("a draft is still there, and so is the alarm that will clear it", async () => {
    const owner = newOwner();
    await userStateFor(owner).addToDraft(owner, { customer: "Beta Stores", items: [{ product: "Tea 1kg", quantity: 2 }] });
    const before = await userStateFor(owner).viewDraft(owner);
    await restart(owner);
    expect(before).not.toBeNull();
    expect(await userStateFor(owner).viewDraft(owner)).toEqual(before);
    expect(await runInDurableObject(userStateFor(owner), (_i: UserState, state) => state.storage.getAlarm())).toBeGreaterThan(Date.now());
  });

  it("a used confirmation stays used", async () => {
    const owner = newOwner();
    expect(await userStateFor(owner).useConfirmation(owner, "c1")).toBe(true);
    await restart(owner);
    expect(await userStateFor(owner).useConfirmation(owner, "c1")).toBe(false);
    expect(await userStateFor(owner).useConfirmation(owner, "c2")).toBe(true);
  });

  it("a submit in progress stays locked, and one that may have saved stays uncertain", async () => {
    const owner = newOwner();
    await userStateFor(owner).addToDraft(owner, { customer: "Beta Stores", items: [{ product: "Tea 1kg", quantity: 1 }] });
    const begun = await userStateFor(owner).beginSubmit(owner, false);
    expect(begun.status).toBe("ready");
    await restart(owner);
    expect((await userStateFor(owner).beginSubmit(owner, false)).status).toBe("in_progress");
    if (begun.status === "ready") await userStateFor(owner).abortSubmit(owner, begun.draft.draft_id, true);
    await restart(owner);
    expect((await userStateFor(owner).beginSubmit(owner, false)).status).toBe("uncertain");
  });

  it("subscriptions and already-delivered events are remembered", async () => {
    const owner = newOwner();
    const event = { eventId: crypto.randomUUID(), name: "order.created" };
    await userStateFor(owner).subscribeEvents(owner, ["order.created"], null, null);
    expect(await userStateFor(owner).acceptEvent(owner, event)).toMatchObject({ status: "deliver" });
    await restart(owner);
    expect((await userStateFor(owner).listSubscriptions(owner)).map((s) => s.name)).toEqual(["order.created"]);
    expect(await userStateFor(owner).acceptEvent(owner, event)).toEqual({ status: "duplicate" });
  });

  it("the write limit still counts the calls made before it, through /mcp", async () => {
    const user = await createUser("Restart limit");
    const now = Date.now();
    for (let i = 0; i < LIMITS.write; i++) await userStateFor(user).takeSlot({ orgId: user.orgId, userId: user.userId }, "write", now);
    await restart({ orgId: user.orgId, userId: user.userId });
    const body = await callTool(await tokenFor(user), "add_to_draft", { items: [{ product: "Tea 1kg", quantity: 1 }] });
    expect(body.result?.content?.[0]?.text).toContain("Rate limit reached");
  });
});
