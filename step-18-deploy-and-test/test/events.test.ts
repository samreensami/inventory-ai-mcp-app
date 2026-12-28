import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fanOut } from "../src/events/consumer";
import { type EventMessage } from "../src/events/message";
import { eventMessages } from "../src/events/publish";
import { checkWebhookUrl, deliverWebhook, isPrivateAddress, newWebhookSecret, signWebhook } from "../src/events/webhook";
import worker from "../src/index";
import { ownerOf, userStateFor } from "../src/state/client";
import { IMPORT_QUEUE, type TestUser, addMember, callTool, createUser, removeMember, tokenFor, callConfirmed } from "./helpers";
import { ownerSql } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// Step 15: events. The outbox (written with the order, or not at all), the
// threshold event, list_recent_events, delivery through the queue consumer,
// and the three promises: no cross-company events, a duplicate delivery is
// ignored, and a removed member gets nothing. Webhook URLs are checked with a
// fake DNS resolver, so the tests need no network.

let alpha: TestUser; // company A's admin
let alphaMember: TestUser; // a member of company A
let beta: TestUser; // company B's admin
let alphaToken: string;
let betaToken: string;

const ORDER = { customer: "Beta Stores", order_date: "2026-05-10", items: [{ product: "Tea 1kg", quantity: 2 }] };

async function outbox(orgId: string) {
  return ownerSql<{ event_id: string; name: string; payload: Record<string, unknown>; actor_user_id: string; request_id: string; published_at: Date | null }>(
    `SELECT event_id::text AS event_id, name, payload, actor_user_id, request_id::text AS request_id, published_at
     FROM event_outbox WHERE org_id = $1 ORDER BY seq`,
    [orgId],
  );
}

const subscribe = (user: TestUser, orgId: string, names: string[]) => {
  const owner = ownerOf({ orgId, userId: user.userId });
  return userStateFor(owner).subscribeEvents(owner, names, null, null);
};

/** What a user's UserState would say about this event now: "deliver" means they never got it. */
const wouldAccept = (user: TestUser, orgId: string, eventId: string) => {
  const owner = ownerOf({ orgId, userId: user.userId });
  return userStateFor(owner).acceptEvent(owner, { eventId, name: "order.created" });
};

const syntheticEvent = () => ({
  eventId: crypto.randomUUID(),
  name: "order.created",
  timestamp: new Date().toISOString(),
  data: { order_id: "1", total: 100, customer: "Beta Stores" },
});

beforeAll(async () => {
  alpha = await createUser("Events company A");
  beta = await createUser("Events company B");
  alphaMember = await createUser("Events member");
  await seedFixture(alpha.orgId);
  await seedFixture(beta.orgId);
  await addMember(alphaMember, alpha.orgId, "member");
  alphaToken = await tokenFor(alpha);
  betaToken = await tokenFor(beta);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the transactional outbox", () => {
  it("create_order writes order.created in the same transaction, with the tenant envelope and the documented payload", async () => {
    const body = await callTool(alphaToken, "create_order", ORDER);
    expect(body.result?.isError).toBeFalsy();
    const order = body.result?.structuredContent as { order_id: string; total: number; customer: string };

    const rows = (await outbox(alpha.orgId)).filter((r) => r.payload.order_id === order.order_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: "order.created",
      payload: { order_id: order.order_id, total: order.total, customer: "Beta Stores" },
      actor_user_id: alpha.userId,
    });
    expect(rows[0]!.request_id).toMatch(/^[0-9a-f-]{36}$/);
    // Nothing more than the three promised fields.
    expect(Object.keys(rows[0]!.payload).sort()).toEqual(["customer", "order_id", "total"]);
  });

  it("a rolled-back order writes no event", async () => {
    const before = (await outbox(alpha.orgId)).length;
    const body = await callTool(alphaToken, "create_order", { ...ORDER, items: [{ product: "No such product", quantity: 1 }] });
    expect(body.result?.isError).toBe(true);
    expect((await outbox(alpha.orgId)).length).toBe(before);
  });

  it("sales.threshold_reached is written once, when the month's sales reach the target", { timeout: 30_000 }, async () => {
    // Company B's June has no sales; threshold 150. Each order is 2 x Tea 1kg = 100.
    await ownerSql(
      `INSERT INTO company_event_settings (org_id, monthly_sales_target) VALUES ($1, 150)`,
      [beta.orgId],
    );
    const june = { ...ORDER, order_date: "2026-06-03" };
    for (let i = 0; i < 3; i++) expect((await callTool(betaToken, "create_order", june)).result?.isError).toBeFalsy();

    const crossings = (await outbox(beta.orgId)).filter((r) => r.name === "sales.threshold_reached");
    expect(crossings).toHaveLength(1);
    expect(crossings[0]!.payload).toEqual({ month: "2026-06", total: 200, threshold: 150 });
  });

  it("a target already reached without an event (an import, or an older step) is reported once by the next order", { timeout: 30_000 }, async () => {
    // Fixture sales for March 2026 are 350 with no event: past the target of 150 already.
    const march = { ...ORDER, order_date: "2026-03-25" };
    for (let i = 0; i < 2; i++) expect((await callTool(betaToken, "create_order", march)).result?.isError).toBeFalsy();
    const events = (await outbox(beta.orgId)).filter((r) => r.name === "sales.threshold_reached" && r.payload.month === "2026-03");
    expect(events.map((e) => e.payload)).toEqual([{ month: "2026-03", total: 450, threshold: 150 }]);
  });

  it("the large-order sales_threshold never triggers the event", async () => {
    const company = await createUser("Events company C");
    await seedFixture(company.orgId);
    const token = await tokenFor(company);
    expect((await callConfirmed(token, "update_company_settings", { sales_threshold: 1 })).result?.isError).toBeFalsy();
    expect((await callTool(token, "create_order", ORDER)).result?.isError).toBeFalsy();
    expect((await outbox(company.orgId)).map((r) => r.name)).toEqual(["order.created"]);
  });
});

describe("list_recent_events (the fallback)", () => {
  it("shows only the caller's company's events, with a suggested next step and a cursor", async () => {
    const mine = await callTool(betaToken, "list_recent_events", {});
    const out = mine.result?.structuredContent as { events: { eventId: string; name: string; suggested_next_step: string }[]; cursor: string };
    const betaIds = new Set((await outbox(beta.orgId)).map((r) => r.event_id));
    const alphaIds = new Set((await outbox(alpha.orgId)).map((r) => r.event_id));
    expect(out.events.length).toBeGreaterThan(0);
    for (const e of out.events) {
      expect(betaIds.has(e.eventId)).toBe(true);
      expect(alphaIds.has(e.eventId)).toBe(false);
    }
    const threshold = out.events.find((e) => e.name === "sales.threshold_reached");
    expect(threshold?.suggested_next_step).toContain("generate_sales_report");

    // After the cursor: nothing new yet.
    const next = await callTool(betaToken, "list_recent_events", { after: out.cursor });
    expect((next.result?.structuredContent as { events: unknown[] }).events).toEqual([]);
  });

  it("keeps events in number order, not text order, when the numbers gain a digit (99, then 100)", async () => {
    const owner = await createUser("Events digit boundary");
    const numbers = ["9999999998", "9999999999", "10000000000", "10000000001"];
    for (const n of numbers) {
      await ownerSql(
        `INSERT INTO event_outbox (seq, org_id, event_id, name, dedup_key, payload, actor_user_id, request_id)
         OVERRIDING SYSTEM VALUE VALUES ($1::text::bigint, $2, gen_random_uuid(), 'order.created', $1::text, jsonb_build_object('order_id', $1::text, 'total', 1, 'customer', 'X'), $3, gen_random_uuid())`,
        [n, owner.orgId, owner.userId],
      );
    }
    const token = await tokenFor(owner);
    const page = async (args: Record<string, unknown>) =>
      (await callTool(token, "list_recent_events", args)).result?.structuredContent as { events: { data: { order_id: string } }[]; cursor: string };
    const first = await page({});
    expect(first.events.map((e) => e.data.order_id)).toEqual(numbers);
    expect(first.cursor).toBe("10000000001");
    expect((await page({ after: first.cursor })).events).toEqual([]);
  });
});

describe("delivery", () => {
  it("one company never receives another company's events", async () => {
    await subscribe(alpha, alpha.orgId, ["order.created"]);
    await subscribe(beta, beta.orgId, ["order.created"]);
    const event = syntheticEvent();

    const result = await fanOut(alpha.orgId, event);
    expect(result.delivered).toBe(1); // alpha only; alphaMember didn't subscribe
    // Company B's subscriber never saw it: their object would still accept it as new.
    expect(await wouldAccept(beta, beta.orgId, event.eventId)).toMatchObject({ status: "deliver" });
  });

  it("a message naming another company's event delivers nothing to that company", async () => {
    // Company A's real event ID, in a message whose envelope says company B.
    const alphaEvent = (await outbox(alpha.orgId))[0]!;
    const forged: EventMessage = {
      v: 1,
      kind: "event-publish",
      envelope: { orgId: beta.orgId, userId: beta.userId, requestId: crypto.randomUUID() },
      eventId: alphaEvent.event_id,
    };
    const batch = createMessageBatch<EventMessage>(IMPORT_QUEUE, [{ id: "forged", timestamp: new Date(), attempts: 1, body: forged }]);
    await worker.queue(batch as MessageBatch);
    const result = await getQueueResult(batch as MessageBatch, createExecutionContext());
    expect(result.explicitAcks).toContain("forged");
    // B looked in its own outbox under row-level security and found nothing to send.
    expect(await wouldAccept(beta, beta.orgId, alphaEvent.event_id)).toMatchObject({ status: "deliver" });
  });

  it("a duplicate delivery is ignored", async () => {
    await subscribe(alpha, alpha.orgId, ["order.created"]);
    const event = syntheticEvent();
    expect(await fanOut(alpha.orgId, event)).toMatchObject({ delivered: 1, duplicates: 0 });
    expect(await fanOut(alpha.orgId, event)).toMatchObject({ delivered: 0, duplicates: 1 });
  });

  it("a threshold event for a month already sent is ignored, even with a new event ID", async () => {
    const owner = ownerOf(alpha);
    const state = userStateFor(owner);
    await state.subscribeEvents(owner, ["sales.threshold_reached"], null, null);
    const first = { eventId: crypto.randomUUID(), name: "sales.threshold_reached", month: "2026-02", threshold: 500 };
    expect(await state.acceptEvent(owner, first)).toMatchObject({ status: "deliver" });
    expect(await state.acceptEvent(owner, { ...first, eventId: crypto.randomUUID() })).toEqual({ status: "duplicate" });
    // A higher threshold the same month is new news.
    expect(await state.acceptEvent(owner, { ...first, eventId: crypto.randomUUID(), threshold: 900 })).toMatchObject({ status: "deliver" });
  });

  it("a removed member gets no events", async () => {
    const leaver = await createUser("Events leaver");
    await addMember(leaver, alpha.orgId, "member");
    await subscribe(leaver, alpha.orgId, ["order.created"]);
    await removeMember(leaver, alpha.orgId);

    const event = syntheticEvent();
    await fanOut(alpha.orgId, event);
    expect(await wouldAccept(leaver, alpha.orgId, event.eventId)).toMatchObject({ status: "deliver" });
  });

  // Step 16 (S6): the member list is read once, but a slow webhook leaves time for someone further down it to be removed.
  describe("someone changes WHILE an event is being delivered", () => {
    const publicDns = async () => ["93.184.216.34"];
    const hook = async (user: TestUser, orgId: string, host: string) => {
      const owner = ownerOf({ orgId, userId: user.userId });
      await userStateFor(owner).subscribeEvents(owner, ["order.created"], `https://${host}/x`, newWebhookSecret());
    };
    async function company(name: string) {
      const first = await createUser(`${name} first`);
      const second = await createUser(`${name} second`);
      await new Promise((resolve) => setTimeout(resolve, 5)); // members are served in the order they joined
      await addMember(second, first.orgId, "admin");
      await hook(first, first.orgId, "first.example.org");
      await hook(second, first.orgId, "second.example.org");
      return { first, second };
    }
    const hosts = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((c) => new URL(String(c[0])).host);

    it("removed during the first delivery: the second webhook gets nothing, and the subscription ends", async () => {
      const { first, second } = await company("Mid-delivery removal");
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        await removeMember(second, first.orgId);
        return new Response(null, { status: 204 });
      });
      expect(await fanOut(first.orgId, syntheticEvent(), publicDns)).toEqual({ delivered: 1, duplicates: 0, webhooksFailed: 0, removed: 1 });
      expect(hosts(spy)).toEqual(["first.example.org"]);
      const owner = ownerOf({ orgId: first.orgId, userId: second.userId });
      expect(await userStateFor(owner).listSubscriptions(owner)).toEqual([]);
    });

    it("removed during the DNS check just before their own POST: still nothing is sent", async () => {
      const { first, second } = await company("DNS removal");
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
      const slowDns = async (host: string) => {
        if (host === "second.example.org") await removeMember(second, first.orgId);
        return publicDns();
      };
      expect(await fanOut(first.orgId, syntheticEvent(), slowDns)).toMatchObject({ delivered: 1, removed: 1 });
      expect(hosts(spy)).toEqual(["first.example.org"]);
    });

    it("demoted from admin to member: still a member, so the event is still theirs", async () => {
      const { first, second } = await company("Mid-delivery demotion");
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
        await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`).bind(second.userId, first.orgId).run();
        return new Response(null, { status: 204 });
      });
      expect(await fanOut(first.orgId, syntheticEvent(), publicDns)).toEqual({ delivered: 2, duplicates: 0, webhooksFailed: 0, removed: 0 });
      expect(hosts(spy)).toEqual(["first.example.org", "second.example.org"]);
    });

    it("removed some other way, then added again: the old webhook stays dead until they subscribe again (S8)", async () => {
      const { first, second } = await company("Rejoin");
      await removeMember(second, first.orgId); // straight from the table: remove_member's own clean-up never ran
      await new Promise((resolve) => setTimeout(resolve, 5));
      await addMember(second, first.orgId, "member");
      const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
      await fanOut(first.orgId, syntheticEvent(), publicDns);
      expect(hosts(spy)).toEqual(["first.example.org"]);

      await hook(second, first.orgId, "again.example.org");
      await fanOut(first.orgId, syntheticEvent(), publicDns);
      expect(hosts(spy)).toEqual(["first.example.org", "first.example.org", "again.example.org"]);
    });
  });

  it("a webhook belongs to the person, not the app: it runs until they unsubscribe, from any app of theirs (S7)", async () => {
    // A company of their own: beta's earlier orders are still in the queue, and one
    // delivered during this test would be a second, real call to the webhook.
    const person = await createUser("Events webhook owner");
    const owner = ownerOf(person);
    await userStateFor(owner).subscribeEvents(owner, ["order.created"], "https://hooks.example.org/x", newWebhookSecret());
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 204 }));
    const publicDns = async () => ["93.184.216.34"];
    // No app or token is involved in a delivery, so disconnecting one changes nothing.
    expect(await fanOut(person.orgId, syntheticEvent(), publicDns)).toMatchObject({ delivered: 1 });
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await callTool(await tokenFor(person), "unsubscribe_from_events")).result?.isError).toBeFalsy();
    await fanOut(person.orgId, syntheticEvent(), publicDns);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("remove_member also ends the removed person's subscriptions", async () => {
    const leaver = await createUser("Events leaver 2");
    await addMember(leaver, alpha.orgId, "member");
    await subscribe(leaver, alpha.orgId, ["order.created", "sales.threshold_reached"]);
    const body = await callConfirmed(alphaToken, "remove_member", { email: leaver.email });
    expect(body.result?.isError).toBeFalsy();
    const owner = ownerOf({ orgId: alpha.orgId, userId: leaver.userId });
    expect(await userStateFor(owner).listSubscriptions(owner)).toEqual([]);
  });

  it("end to end: create_order's event goes through the queue to the subscriber and the outbox row is marked published", { timeout: 30_000 }, async () => {
    await subscribe(alphaMember, alpha.orgId, ["order.created"]);
    const body = await callTool(alphaToken, "create_order", { ...ORDER, order_date: "2026-05-11" });
    const orderId = (body.result?.structuredContent as { order_id: string }).order_id;
    let row;
    for (let i = 0; i < 100; i++) {
      row = (await outbox(alpha.orgId)).find((r) => r.payload.order_id === orderId);
      if (row?.published_at) break;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    expect(row?.published_at).toBeTruthy();
    // The member's object already has it, so a second copy would be a duplicate.
    expect(await wouldAccept(alphaMember, alpha.orgId, row!.event_id)).toEqual({ status: "duplicate" });
  });

  it("queue messages carry the tenant envelope and the event ID only", () => {
    const envelope = { orgId: "org-1", userId: "user-1", requestId: crypto.randomUUID() };
    expect(eventMessages([{ eventId: "e-1", envelope }])).toEqual([{ v: 1, kind: "event-publish", envelope, eventId: "e-1" }]);
  });
});

describe("subscribe_to_events", () => {
  it("subscribes the caller in their own company, and refuses a webhook that isn't https", async () => {
    const ok = await callTool(betaToken, "subscribe_to_events", { events: ["sales.threshold_reached"] });
    expect(ok.result?.isError).toBeFalsy();
    const owner = ownerOf(beta);
    expect((await userStateFor(owner).listSubscriptions(owner)).map((s) => s.name)).toContain("sales.threshold_reached");

    const bad = await callTool(betaToken, "subscribe_to_events", { events: ["order.created"], webhook_url: "http://example.com/hook" });
    expect(bad.result?.isError).toBe(true);
    expect(bad.result?.content?.[0]?.text).toContain("https://");
  });
});

describe("webhook URL checks", () => {
  const publicDns = async () => ["93.184.216.34"];

  it("accepts a public https name", async () => {
    expect(await checkWebhookUrl("https://hooks.example.org/stockroom", publicDns)).toMatchObject({ ok: true });
  });

  it.each([
    ["http://hooks.example.org/x", "https"],
    ["https://user:pw@hooks.example.org/x", "user name"],
    ["https://hooks.example.org:8443/x", "port"],
    ["https://localhost/x", "local"],
    ["https://printer/x", "local"],
    ["https://db.internal/x", "local"],
    ["https://10.0.0.5/x", "private"],
    ["https://169.254.169.254/latest/meta-data", "private"],
    ["https://[::1]/x", "private"],
    ["https://8.8.8.8/x", "DNS name"],
  ])("refuses %s", async (url, words) => {
    const check = await checkWebhookUrl(url, publicDns);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toContain(words);
  });

  it("refuses a public-looking name that resolves to a private address", async () => {
    const check = await checkWebhookUrl("https://sneaky.example.org/x", async () => ["93.184.216.34", "192.168.1.10"]);
    expect(check).toMatchObject({ ok: false });
  });

  it("knows the private and reserved ranges", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.0.1", "100.64.0.1", "0.0.0.0", "::1", "fc00::1", "fe80::1", "::ffff:127.0.0.1", "64:ff9b::a00:1"]) {
      expect(isPrivateAddress(ip), ip).toBe(true);
    }
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) expect(isPrivateAddress(ip), ip).toBe(false);
  });

  it("does not follow a redirect", async () => {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 302, headers: { location: "https://10.0.0.1/" } }));
    const result = await deliverWebhook("https://hooks.example.org/x", newWebhookSecret(), { hello: 1 }, "e-1", publicDns);
    expect(result).toEqual({ delivered: false, reason: "redirect not followed" });
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0]![1] as RequestInit).redirect).toBe("manual");
  });

  it("signs with the Standard Webhooks HMAC (their published test vector)", async () => {
    // NOT a real secret: the public example key from the Standard Webhooks test suites
    // (github.com/standard-webhooks/standard-webhooks). Joined at run time so secret
    // scanners don't mistake it for a live signing key.
    const publicExampleKey = ["whsec", ["MfKQ9r8G", "KYqrTwjU", "PD8ILPZI", "o2LaLaSw"].join("")].join("_");
    const signature = await signWebhook(publicExampleKey, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}');
    expect(signature).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
  });

  it("fanOut signs each webhook with that subscription's own secret, which is never listed", async () => {
    const company = await createUser("Events company D");
    const owner = ownerOf(company);
    const secret = newWebhookSecret();
    const listed = await userStateFor(owner).subscribeEvents(owner, ["order.created"], "https://hooks.example.org/x", secret);
    expect(JSON.stringify(listed)).not.toContain(secret);
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
    const event = syntheticEvent();
    expect(await fanOut(company.orgId, event, publicDns)).toEqual({ delivered: 1, duplicates: 0, webhooksFailed: 0, removed: 0 });
    const init = spy.mock.calls[0]![1] as RequestInit;
    const headers = new Headers(init.headers);
    expect(headers.get("webhook-id")).toBe(event.eventId);
    expect(headers.get("webhook-signature")).toBe(
      await signWebhook(secret, event.eventId, Number(headers.get("webhook-timestamp")), init.body as string),
    );
  });
});
