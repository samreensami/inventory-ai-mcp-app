import { env } from "cloudflare:workers";
import { listCompanyMembers } from "../auth/memberships";
import { DatabaseUnavailableError, findPlacement, forTenant } from "../db/tenant";
import { ownerOf, userStateFor } from "../state/client";
import { type EventMessage, eventMessageSchema } from "./message";
import { loadEvent, markPublished } from "./outbox";
import type { ThresholdReached } from "./types";
import { type Resolver, deliverWebhook, resolveWithDoh } from "./webhook";

// Step 15: the event consumer, run by queue() in src/index.ts for messages of
// kind "event-publish". Like the import consumer, it resolves the tenant from
// the message's envelope, so it may look up placements itself.
//
// For one event:
//   1. read it from the outbox, in the company's own database (a message
//      can't invent or change an event, and another company's ID is "not found");
//   2. list the company's CURRENT members from D1, now: someone removed since
//      the order was placed is not on the list and gets nothing;
//   3. offer it to each member's UserState, which delivers only if they
//      subscribed and haven't had this event ID already (dedup);
//   4. POST it to the member's webhook, if they gave one;
//   5. mark the outbox row published.
// Delivery is at least once: a crash between 3 and 5 retries the message, and
// step 3 turns the repeat into "duplicate" for everyone already served.

const backoff = (attempts: number) => Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);

function log(msg: EventMessage | undefined, text: string): void {
  // The company, request and event only: never the payload or a webhook URL.
  const who = msg ? `org:${msg.envelope.orgId} request:${msg.envelope.requestId} event:${msg.eventId}` : "org:- request:-";
  console.log(`${who} ${text}`);
}

export interface FanOutResult {
  delivered: number;
  duplicates: number;
  webhooksFailed: number;
}

/**
 * Offers one event to every current member of `orgId` who subscribed.
 * Exported for the tests, which pass a fake DNS resolver.
 */
export async function fanOut(
  orgId: string,
  event: { eventId: string; name: string; timestamp: string; data: unknown },
  resolve: Resolver = resolveWithDoh,
): Promise<FanOutResult> {
  const members = await listCompanyMembers(env.AUTH_DB, orgId);
  const threshold = event.name === "sales.threshold_reached" ? (event.data as ThresholdReached) : undefined;
  const result: FanOutResult = { delivered: 0, duplicates: 0, webhooksFailed: 0 };
  for (const member of members) {
    // Named from the company and the member's ID from D1, never from the message body.
    const owner = ownerOf({ orgId, userId: member.userId });
    const decision = await userStateFor(owner).acceptEvent(owner, {
      eventId: event.eventId,
      name: event.name,
      month: threshold?.month,
      threshold: threshold?.threshold,
    });
    if (decision.status === "duplicate") result.duplicates++;
    if (decision.status !== "deliver") continue;
    result.delivered++;
    if (decision.webhookUrl && decision.webhookSecret) {
      // Best effort: a webhook that fails is logged, not retried (the event is
      // already marked seen for this user). list_recent_events still has it.
      const sent = await deliverWebhook(
        decision.webhookUrl,
        decision.webhookSecret,
        { eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data },
        event.eventId,
        resolve,
      );
      if (!sent.delivered) result.webhooksFailed++;
    }
  }
  return result;
}

/** One event message, from the main queue or (deadLetter) the dead-letter queue. */
export async function handleEventMessage(message: Message, deadLetter: boolean): Promise<void> {
  const parsed = eventMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    log(undefined, "malformed event message dropped");
    return message.ack();
  }
  const msg = parsed.data;
  if (deadLetter) {
    // Out of retries. The row stays unpublished, so the outbox relay sends it again later.
    log(msg, "dead letter: left unpublished in the outbox for the relay");
    return message.ack();
  }
  try {
    const placement = await findPlacement(msg.envelope.orgId, msg.envelope.requestId);
    if (!placement) {
      log(msg, "company has no placement; dropped");
      return message.ack();
    }
    const scope = { orgId: msg.envelope.orgId, databaseBinding: placement.databaseBinding, requestId: msg.envelope.requestId };
    const event = await forTenant(scope, (db) => loadEvent(db, msg.eventId));
    if (!event) {
      log(msg, "no such event in this company; dropped");
      return message.ack();
    }
    const outcome = await fanOut(msg.envelope.orgId, event);
    if (!event.published) await forTenant(scope, (db) => markPublished(db, msg.eventId));
    log(msg, `${event.name}: delivered ${outcome.delivered}, duplicates ${outcome.duplicates}, webhooks failed ${outcome.webhooksFailed}`);
    message.ack();
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) return message.retry({ delaySeconds: backoff(message.attempts) });
    throw error;
  }
}
