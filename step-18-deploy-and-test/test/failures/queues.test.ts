import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { forTenant } from "../../src/db/tenant";
import { EVENT_DLQ, EVENT_QUEUE, type EventMessage } from "../../src/events/message";
import { parseImportCsv } from "../../src/imports/csv";
import { IMPORT_DLQ, IMPORT_QUEUE, type ImportMessage } from "../../src/imports/message";
import { importMessages } from "../../src/imports/queue";
import { recordImport } from "../../src/imports/store";
import worker from "../../src/index";
import { ownerOf, userStateFor } from "../../src/state/client";
import { type TestUser, type ToolBody, callConfirmed, callTool, createUser, tokenFor } from "../helpers";
import { ownerSql } from "../owner-db";
import { seedFixture } from "../sales-fixture";
import { databaseDown, replaceBinding } from "./outages";

// Step 17, integration group 4: outages in background work. Nobody is
// watching a queue, so a message that is acked too early is lost in silence.

const text = (body: ToolBody) => body.result?.content?.[0]?.text ?? "";
const CSV = "order_date,customer,product,quantity\n2026-05-01,Beta Stores,Tea 1kg,2\n2026-05-02,Gamma Mart,Rice 5kg,1";
const ORDER = { customer: "Beta Stores", order_date: "2026-05-10", items: [{ product: "Tea 1kg", quantity: 2 }] };

let user: TestUser;
let token: string;
let undo: (() => void) | undefined;

beforeAll(async () => {
  user = await createUser("Queue outage company");
  await seedFixture(user.orgId);
  token = await tokenFor(user);
});

beforeEach(() => {
  for (const level of ["error", "warn"] as const) vi.spyOn(console, level).mockImplementation(() => {});
});

afterEach(() => {
  undo?.();
  undo = undefined;
  vi.restoreAllMocks();
});

async function deliver(queue: string, body: ImportMessage | EventMessage, attempts = 1) {
  const batch = createMessageBatch(queue, [{ id: "m1", timestamp: new Date(), attempts, body }]) as MessageBatch;
  // The queue's own result leaves out how long to wait, so read it from the call.
  const retry = vi.spyOn(batch.messages[0]!, "retry");
  await worker.queue(batch);
  const { explicitAcks, retryMessages } = await getQueueResult(batch, createExecutionContext());
  return { acked: explicitAcks.length === 1, retried: retryMessages.length === 1, delay: retry.mock.calls[0]?.[0]?.delaySeconds };
}

const orders = async () => (await ownerSql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.orgId]))[0]!.n;
const importRow = async (importId: string) =>
  (await ownerSql<{ status: string; stopped_reason: string | null }>("SELECT status, stopped_reason FROM imports WHERE org_id = $1 AND import_id = $2", [user.orgId, importId]))[0];
const outboxRow = async (eventId: string) =>
  (await ownerSql<{ published_at: Date | null }>("SELECT published_at FROM event_outbox WHERE org_id = $1 AND event_id = $2", [user.orgId, eventId]))[0];

/** An import recorded as the tool would, with its one message NOT sent. */
async function startImport() {
  const parsed = parseImportCsv(CSV);
  if (!parsed.ok) throw new Error(parsed.error);
  const importId = crypto.randomUUID();
  const [message] = importMessages({ orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() }, importId, parsed.rows);
  await forTenant(user, (db) => recordImport(db, { importId, startedBy: user.userId, totalRows: 2, batches: 1 }));
  return { importId, message: message! };
}

/** A real order whose event stays in the outbox, because the queue refused it. */
async function orderWithUnsentEvent() {
  undo = replaceBinding("ORDER_IMPORTS", { sendBatch: async () => Promise.reject(new Error("queue down (simulated)")) });
  const body = await callTool(token, "create_order", ORDER);
  undo();
  const { order_id } = body.result?.structuredContent as { order_id: string };
  const [row] = await ownerSql<{ event_id: string }>(
    "SELECT event_id::text AS event_id FROM event_outbox WHERE org_id = $1 AND payload->>'order_id' = $2", [user.orgId, order_id]);
  const message: EventMessage = {
    v: 1, kind: "event-publish", eventId: row!.event_id, envelope: { orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() },
  };
  return { body, eventId: row!.event_id, message };
}

describe("an import while the database is down", () => {
  it("is retried, waiting longer each time, and then imports each row once", { timeout: 30_000 }, async () => {
    const { importId, message } = await startImport();
    const before = await orders();
    databaseDown();
    expect(await deliver(IMPORT_QUEUE, message, 1)).toEqual({ acked: false, retried: true, delay: 30 });
    expect(await deliver(IMPORT_QUEUE, message, 3)).toEqual({ acked: false, retried: true, delay: 120 });
    expect((await deliver(IMPORT_QUEUE, message, 20)).delay).toBe(600);
    expect(await orders()).toBe(before);
    vi.restoreAllMocks();

    expect(await deliver(IMPORT_QUEUE, message, 4)).toMatchObject({ acked: true, retried: false });
    expect(await orders()).toBe(before + 2);
    expect((await importRow(importId))?.status).toBe("finished");
  });

  it("goes down between the rights check and the write: retried, with nothing half-written", async () => {
    const { importId, message } = await startImport();
    const before = await orders();
    const fault = databaseDown(1); // the placement lookup works, the import's own transaction doesn't
    expect(await deliver(IMPORT_QUEUE, message)).toMatchObject({ acked: false, retried: true });
    expect(fault.refused()).toBe(1);
    expect(await orders()).toBe(before);
    expect((await importRow(importId))?.status).toBe("running");
  });

  it("a dead import isn't dropped either: its cleanup waits for the database", async () => {
    const { importId, message } = await startImport();
    databaseDown();
    expect(await deliver(IMPORT_DLQ, message)).toMatchObject({ acked: false, retried: true });
    vi.restoreAllMocks();
    expect(await deliver(IMPORT_DLQ, message, 2)).toMatchObject({ acked: true });
    expect((await importRow(importId))?.status).toBe("finished");
  });
});

describe("an event while something is down", () => {
  it("the queue refuses it: the order still succeeds, and the event waits in the outbox", async () => {
    const { body, eventId } = await orderWithUnsentEvent();
    expect(body.result?.isError, text(body)).toBeFalsy();
    expect(await outboxRow(eventId)).toEqual({ published_at: null });
  });

  it("the next order after a minute sends the waiting event again", async () => {
    const { eventId } = await orderWithUnsentEvent();
    await ownerSql("UPDATE event_outbox SET created_at = now() - interval '2 minutes' WHERE org_id = $1 AND event_id = $2", [user.orgId, eventId]);
    const sent: string[] = [];
    undo = replaceBinding("ORDER_IMPORTS", {
      sendBatch: async (batch: { body: EventMessage }[]) => void sent.push(...batch.map((m) => m.body.eventId)),
    });
    await callTool(token, "create_order", ORDER);
    expect(sent).toContain(eventId);
    expect(sent.length).toBeGreaterThanOrEqual(2); // the new order's own event too
  });

  it("the database is down: retried, and delivered to the subscriber once it is back", { timeout: 30_000 }, async () => {
    const owner = ownerOf(user);
    await userStateFor(owner).subscribeEvents(owner, ["order.created"], null, null);
    const { eventId, message } = await orderWithUnsentEvent();
    databaseDown();
    expect(await deliver(EVENT_QUEUE, message, 2)).toEqual({ acked: false, retried: true, delay: 60 });
    vi.restoreAllMocks();
    expect((await outboxRow(eventId))?.published_at).toBeNull();

    expect(await deliver(EVENT_QUEUE, message, 3)).toMatchObject({ acked: true });
    expect((await outboxRow(eventId))?.published_at).toBeInstanceOf(Date);
    expect(await userStateFor(owner).acceptEvent(owner, { eventId, name: "order.created" })).toEqual({ status: "duplicate" });
  });

  it("a dead event message is dropped, but the event stays unpublished, so the relay sends it later", async () => {
    const { eventId, message } = await orderWithUnsentEvent();
    expect(await deliver(EVENT_DLQ, message)).toMatchObject({ acked: true, retried: false });
    expect(await outboxRow(eventId)).toEqual({ published_at: null });
  });

  it("a malformed event message is dropped, not retried forever", async () => {
    const { message } = await orderWithUnsentEvent();
    expect(await deliver(EVENT_QUEUE, { ...message, eventId: "not-an-id" })).toMatchObject({ acked: true, retried: false });
  });
});

it("bulk_import_orders when the queue is down: says nothing was imported, and the import's status agrees", async () => {
  const before = await orders();
  undo = replaceBinding("ORDER_IMPORTS", { sendBatch: async () => Promise.reject(new Error("queue down (simulated)")) });
  const body = await callConfirmed(token, "bulk_import_orders", { csv: CSV });
  expect(body.result?.isError).toBe(true);
  expect(text(body)).toContain("Nothing was imported");
  expect(await orders()).toBe(before);
  const [latest] = await ownerSql<{ status: string; stopped_reason: string }>(
    "SELECT status, stopped_reason FROM imports WHERE org_id = $1 AND status = 'stopped'", [user.orgId]);
  expect(latest?.stopped_reason).toContain("queue did not accept");
});
