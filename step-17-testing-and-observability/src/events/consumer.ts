import { env } from "cloudflare:workers";
import { findRole, listCompanyMembers } from "../auth/memberships";
import { DatabaseUnavailableError } from "../db/tenant";
import { type LogFields, logLine } from "../log";
import { ownerOf, userStateFor } from "../state/client";
import { type EventMessage, eventMessageSchema } from "./message";
import { NO_PLACEMENT, runAsService } from "../tenant/service";
import type { TraceSpan } from "../trace";
import type { ThresholdReached } from "./types";
import { NO_LONGER_ALLOWED, type Resolver, deliverWebhook, resolveWithDoh } from "./webhook";

// Step 15: the event consumer, run by queue() in src/index.ts for messages of
// kind "event-publish". Nobody is behind a delivery: the person who placed the
// order didn't ask for it, and may be gone. So it reads and marks the event as
// the "event-delivery" service (src/tenant/service.ts), and each RECIPIENT's
// own rights are what counts.
//
// For one event:
//   1. read it from the outbox, in the company's own database (a message
//      can't invent or change an event, and another company's ID is "not found");
//   2. list the company's CURRENT members from D1, now: someone removed since
//      the order was placed is not on the list and gets nothing;
//   3. offer it to each member's UserState, which delivers only if they
//      subscribed and haven't had this event ID already (dedup);
//   4. POST it to the member's webhook, if they gave one, after checking once
//      more, right before the POST, that they are still a member (step 16: a
//      slow webhook earlier in the list leaves time to remove someone);
//   5. mark the outbox row published.
// Delivery is at least once: a crash between 3 and 5 retries the message, and
// step 3 turns the repeat into "duplicate" for everyone already served.

const backoff = (attempts: number) => Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);

function log(msg: EventMessage | undefined, result: string, more: LogFields = {}): void {
  // The company, request, event and counts only: never the payload or a webhook URL.
  logLine("info", "event_message", { orgId: msg?.envelope.orgId, requestId: msg?.envelope.requestId, eventId: msg?.eventId, result, ...more });
}

export interface FanOutResult {
  delivered: number;
  duplicates: number;
  webhooksFailed: number;
  /** Removed while this event was being delivered: nothing was sent, and their subscriptions ended. */
  removed: number;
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
  const result: FanOutResult = { delivered: 0, duplicates: 0, webhooksFailed: 0, removed: 0 };
  for (const member of members) {
    // Named from the company and the member's ID from D1, never from the message body.
    const owner = ownerOf({ orgId, userId: member.userId });
    const decision = await userStateFor(owner).acceptEvent(owner, {
      eventId: event.eventId,
      name: event.name,
      month: threshold?.month,
      threshold: threshold?.threshold,
      memberSince: Date.parse(member.joinedAt),
    });
    if (decision.status === "duplicate") result.duplicates++;
    if (decision.status !== "deliver") continue;
    if (decision.webhookUrl && decision.webhookSecret) {
      // Best effort: a webhook that fails is logged, not retried (the event is
      // already marked seen for this user). list_recent_events still has it.
      const sent = await deliverWebhook(
        decision.webhookUrl,
        decision.webhookSecret,
        { eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data },
        event.eventId,
        resolve,
        // Any role may receive events, so only a removal stops this, not a demotion.
        // If D1 doesn't answer this throws, and nothing is sent: unknown is not yes.
        async () => (await findRole(env.AUTH_DB, member.userId, orgId)) !== null,
      );
      if (sent.reason === NO_LONGER_ALLOWED) {
        result.removed++;
        await userStateFor(owner).unsubscribeEvents(owner, null);
        continue;
      }
      if (!sent.delivered) result.webhooksFailed++;
    }
    result.delivered++;
  }
  return result;
}

/** One event message, from the main queue or (deadLetter) the dead-letter queue. */
export async function handleEventMessage(message: Message, deadLetter: boolean, span: TraceSpan): Promise<void> {
  const parsed = eventMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    log(undefined, "malformed");
    return message.ack();
  }
  const msg = parsed.data;
  span.set({ "org.id": msg.envelope.orgId, "request.id": msg.envelope.requestId, "event.id": msg.eventId });
  if (deadLetter) {
    // Out of retries. The row stays unpublished, so the outbox relay sends it again later.
    log(msg, "dead_letter");
    return message.ack();
  }
  try {
    const event = await runAsService("event-delivery", "loadEvent", msg.envelope, msg.eventId);
    if (event === NO_PLACEMENT) {
      log(msg, "no_placement");
      return message.ack();
    }
    if (!event) {
      log(msg, "not_found");
      return message.ack();
    }
    const outcome = await fanOut(msg.envelope.orgId, event);
    if (!event.published) await runAsService("event-delivery", "markPublished", msg.envelope, msg.eventId);
    log(msg, "delivered", { name: event.name, ...outcome });
    message.ack();
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) {
      log(msg, "retry", { attempt: message.attempts });
      return message.retry({ delaySeconds: backoff(message.attempts) });
    }
    throw error;
  }
}
