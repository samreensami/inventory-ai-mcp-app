import type { TenantDb } from "../db/tenant";
import type { CreatedOrder } from "../sales/orders";
import type { TenantEnvelope } from "../tenant/names";
import { type DeliveredEvent, type EventName, PAYLOAD_SCHEMAS } from "./types";

// Step 15: the transactional outbox (migration 0014). Every function runs
// inside the caller's forTenant() transaction; $1 is always db.orgId.
//
// recordOrderEvents() runs in the SAME transaction as createOrder(), so the
// order and its events commit together or not at all. Publishing happens
// only after COMMIT (src/events/publish.ts).

/** An outbox row still to send: its ID and the envelope it was written with. */
export interface OutboxRef {
  eventId: string;
  envelope: TenantEnvelope;
}

/** How long a row may stay unpublished before the next order in the company sends it again. */
export const RELAY_AFTER_SECONDS = 60;

const INSERT_EVENT_SQL = `
  INSERT INTO event_outbox (org_id, event_id, name, dedup_key, payload, actor_user_id, request_id)
  VALUES ($1, $2::uuid, $3, $4, $5::jsonb, $6, $7::uuid)
  ON CONFLICT (org_id, dedup_key) DO NOTHING
  RETURNING event_id::text AS event_id`;

const THRESHOLD_SQL = `SELECT monthly_sales_target::float8 AS threshold FROM company_event_settings WHERE org_id = $1`;

// The month's sales, including the order just inserted in this transaction.
// createOrder holds the company's order-number lock until COMMIT, so no other
// order in the company can change this total between this read and COMMIT.
const MONTH_TOTAL_SQL = `
  SELECT coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS total
  FROM orders o
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < ($2::date + interval '1 month')`;

// Rows the queue never finished, oldest first, sent again by the next order.
const STUCK_EVENTS_SQL = `
  SELECT event_id::text AS event_id, actor_user_id, request_id::text AS request_id
  FROM event_outbox
  WHERE org_id = $1 AND published_at IS NULL AND created_at < now() - make_interval(secs => $2)
  ORDER BY created_at LIMIT 20`;

const LOAD_EVENT_SQL = `
  SELECT event_id::text AS event_id, name, payload, created_at, published_at
  FROM event_outbox WHERE org_id = $1 AND event_id = $2::uuid`;

const MARK_PUBLISHED_SQL = `
  UPDATE event_outbox SET published_at = now()
  WHERE org_id = $1 AND event_id = $2::uuid AND published_at IS NULL`;

// $2 names (NULL for all), $3 the cursor's seq (NULL for the latest), $4 limit.
// Without a cursor: the latest events. With one: the events after it, oldest first.
const LIST_EVENTS_SQL = `
  SELECT seq::text AS seq, event_id::text AS event_id, name, payload, created_at
  FROM (
    SELECT * FROM event_outbox
    WHERE org_id = $1
      AND ($2::text[] IS NULL OR name = ANY($2::text[]))
      AND ($3::bigint IS NULL OR seq > $3::bigint)
    ORDER BY CASE WHEN $3::bigint IS NULL THEN -seq ELSE seq END
    LIMIT $4
  ) recent
  ORDER BY recent.seq`; // "recent.": plain seq would mean the text copy above, where "100" sorts before "99"

/** Every query this file runs, for the query check in test/query-check.test.ts. */
export const EVENT_QUERIES = {
  INSERT_EVENT_SQL,
  THRESHOLD_SQL,
  MONTH_TOTAL_SQL,
  STUCK_EVENTS_SQL,
  LOAD_EVENT_SQL,
  MARK_PUBLISHED_SQL,
  LIST_EVENTS_SQL,
};

async function insertEvent(
  db: TenantDb,
  envelope: TenantEnvelope,
  name: EventName,
  dedupKey: string,
  payload: unknown,
): Promise<OutboxRef | null> {
  // Checked against the documented schema before it is stored: an event
  // can't grow fields that the docs don't promise.
  const data = PAYLOAD_SCHEMAS[name].parse(payload);
  const eventId = crypto.randomUUID();
  const [row] = await db.query<{ event_id: string }>(INSERT_EVENT_SQL, [
    db.orgId,
    eventId,
    name,
    dedupKey,
    JSON.stringify(data),
    envelope.userId,
    envelope.requestId,
  ]);
  return row ? { eventId: row.event_id, envelope } : null;
}

/**
 * Writes order.created for `order` and, if its month's sales have reached the
 * company's monthly target, sales.threshold_reached (once: see dedup_key). Also returns
 * any older rows still unpublished, so the caller can send them again after
 * COMMIT (the outbox relay, with no extra transaction).
 */
export async function recordOrderEvents(
  db: TenantDb,
  envelope: TenantEnvelope,
  order: Pick<CreatedOrder, "order_id" | "order_date" | "customer" | "total">,
): Promise<{ created: OutboxRef[]; stuck: OutboxRef[] }> {
  if (envelope.orgId !== db.orgId) throw new Error("The envelope's company doesn't match this transaction's company.");
  const created: OutboxRef[] = [];

  const orderEvent = await insertEvent(db, envelope, "order.created", `order:${order.order_id}`, {
    order_id: order.order_id,
    total: order.total,
    customer: order.customer.slice(0, 200),
  });
  if (orderEvent) created.push(orderEvent);

  const [setting] = await db.query<{ threshold: number }>(THRESHOLD_SQL, [db.orgId]);
  const threshold = setting?.threshold ?? 0;
  if (threshold > 0) {
    const month = order.order_date.slice(0, 7);
    const [row] = await db.query<{ total: number }>(MONTH_TOTAL_SQL, [db.orgId, `${month}-01`]);
    const after = Math.round((row?.total ?? 0) * 100) / 100;
    // Not "did THIS order cross it": a bulk import, or an older deployed step on
    // the same database, may have crossed it without sending an event. The
    // dedup_key lets only the first order that finds it reached send one.
    if (after >= threshold) {
      const thresholdEvent = await insertEvent(db, envelope, "sales.threshold_reached", `threshold:${month}:${threshold}`, {
        month,
        total: after,
        threshold,
      });
      if (thresholdEvent) created.push(thresholdEvent);
    }
  }

  const stuckRows = await db.query<{ event_id: string; actor_user_id: string; request_id: string }>(STUCK_EVENTS_SQL, [
    db.orgId,
    RELAY_AFTER_SECONDS,
  ]);
  const stuck = stuckRows.map((r) => ({
    eventId: r.event_id,
    envelope: { orgId: db.orgId, userId: r.actor_user_id, requestId: r.request_id },
  }));
  return { created, stuck };
}

interface EventRow extends Record<string, unknown> {
  event_id: string;
  name: EventName;
  payload: DeliveredEvent["data"];
  created_at: Date | string;
}

function toDelivered(row: EventRow): DeliveredEvent {
  return { eventId: row.event_id, name: row.name, timestamp: new Date(row.created_at).toISOString(), data: row.payload };
}

/** One event of this company, or null (missing, or another company's: the same answer). */
export async function loadEvent(db: TenantDb, eventId: string): Promise<(DeliveredEvent & { published: boolean }) | null> {
  const [row] = await db.query<EventRow & { published_at: Date | null }>(LOAD_EVENT_SQL, [db.orgId, eventId]);
  return row ? { ...toDelivered(row), published: row.published_at !== null } : null;
}

export async function markPublished(db: TenantDb, eventId: string): Promise<void> {
  await db.query(MARK_PUBLISHED_SQL, [db.orgId, eventId]);
}

export interface EventPage {
  events: (DeliveredEvent & { seq: string })[];
  /** Pass back as `after` to get only newer events. Null when there are no events yet. */
  cursor: string | null;
}

export async function listRecentEvents(
  db: TenantDb,
  options: { names?: readonly EventName[] | undefined; after?: string | undefined; limit: number },
): Promise<EventPage> {
  const rows = await db.query<EventRow & { seq: string }>(LIST_EVENTS_SQL, [
    db.orgId,
    options.names && options.names.length > 0 ? [...options.names] : null,
    options.after ?? null,
    options.limit,
  ]);
  const events = rows.map((r) => ({ ...toDelivered(r), seq: r.seq }));
  return { events, cursor: events.at(-1)?.seq ?? options.after ?? null };
}
