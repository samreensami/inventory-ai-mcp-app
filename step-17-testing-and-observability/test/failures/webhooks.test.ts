import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fanOut } from "../../src/events/consumer";
import { newWebhookSecret } from "../../src/events/webhook";
import { ownerOf, userStateFor } from "../../src/state/client";
import { type TestUser, addMember, callTool, createUser, tokenFor } from "../helpers";
import { seedFixture } from "../sales-fixture";

// Step 17, integration group 5: a subscriber's own server is broken. That is
// outside our control, so it must cost only that subscriber, and lose nothing.

const publicDns = async () => ["93.184.216.34"];
const HEALTHY = "healthy.example.org";
const BROKEN = "broken.example.org";

let broken: TestUser;
let healthy: TestUser;
let token: string;

const hook = async (user: TestUser, host: string, events = ["order.created"]) => {
  const owner = ownerOf({ orgId: broken.orgId, userId: user.userId });
  await userStateFor(owner).subscribeEvents(owner, events, `https://${host}/hook`, newWebhookSecret());
};

beforeAll(async () => {
  broken = await createUser("Broken receiver");
  healthy = await createUser("Healthy receiver");
  await seedFixture(broken.orgId);
  await new Promise((resolve) => setTimeout(resolve, 5)); // served in the order they joined: the broken one first
  await addMember(healthy, broken.orgId, "member");
  await hook(broken, BROKEN);
  await hook(healthy, HEALTHY);
  token = await tokenFor(broken);
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** Answers for the healthy receiver, and `fail` for the broken one. Returns the hosts called. */
function receivers(fail: (init?: RequestInit) => Promise<Response>): string[] {
  const hosts: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const { host } = new URL(input instanceof Request ? input.url : String(input));
    hosts.push(host);
    return host === BROKEN ? fail(init as RequestInit) : new Response(null, { status: 204 });
  });
  return hosts;
}

const event = () => ({
  eventId: crypto.randomUUID(), name: "order.created", timestamp: new Date().toISOString(),
  data: { order_id: "1", total: 100, customer: "Beta Stores" },
});

describe("one broken receiver", () => {
  it.each([
    ["answers 500", async () => new Response("oops", { status: 500 })],
    ["refuses the connection", async () => Promise.reject(new TypeError("connection refused"))],
    ["answers 410 Gone", async () => new Response(null, { status: 410 })],
  ])("%s: the next subscriber still gets the event", async (_what, fail) => {
    const hosts = receivers(fail);
    expect(await fanOut(broken.orgId, event(), publicDns)).toMatchObject({ webhooksFailed: 1, removed: 0 });
    expect(hosts).toEqual([BROKEN, HEALTHY]);
  });

  it("never answers: given up on after about 5 seconds, then the next subscriber gets it", { timeout: 20_000 }, async () => {
    // Like a real fetch, this one ends only when its signal says so.
    const hosts = receivers((init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))));
    const started = Date.now();
    expect(await fanOut(broken.orgId, event(), publicDns)).toMatchObject({ webhooksFailed: 1 });
    const took = Date.now() - started;
    expect(took).toBeGreaterThan(4000);
    expect(took).toBeLessThan(12_000);
    expect(hosts).toEqual([BROKEN, HEALTHY]);
  });
});

it("an event whose webhook failed is still in list_recent_events", async () => {
  // Nothing leaves the machine: any delivery the local queue starts meets the same broken receiver.
  receivers(async () => new Response(null, { status: 500 }));
  const created = await callTool(token, "create_order", { customer: "Beta Stores", order_date: "2026-05-10", items: [{ product: "Tea 1kg", quantity: 2 }] });
  const { order_id } = created.result?.structuredContent as { order_id: string };
  type Listed = { events: { eventId: string; name: string; timestamp: string; data: { order_id?: string } }[] };
  const list = async () => (await callTool(token, "list_recent_events")).result?.structuredContent as Listed;
  const mine = (await list()).events.find((e) => e.data.order_id === order_id);
  expect(mine).toBeDefined();
  await fanOut(broken.orgId, mine!, publicDns);
  expect((await list()).events.some((e) => e.eventId === mine!.eventId)).toBe(true);
});

it("stopping one event keeps the other subscription", async () => {
  receivers(async () => new Response(null, { status: 500 }));
  await hook(broken, BROKEN, ["order.created", "sales.threshold_reached"]);
  const body = await callTool(token, "unsubscribe_from_events", { events: ["order.created"] });
  expect((body.result?.structuredContent as { subscriptions: { name: string }[] }).subscriptions.map((s) => s.name)).toEqual(["sales.threshold_reached"]);
  const hosts = receivers(async () => new Response(null, { status: 204 }));
  await fanOut(broken.orgId, event(), publicDns);
  expect(hosts).toEqual([HEALTHY]);
});
