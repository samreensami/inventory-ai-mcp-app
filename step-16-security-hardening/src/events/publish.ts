import { env } from "cloudflare:workers";
import type { EventMessage } from "./message";
import type { OutboxRef } from "./outbox";

// Step 15: the producer. Called only AFTER the transaction that wrote the
// outbox rows has committed. One sendBatch puts every event on this step's
// queue and returns at once, so a slow subscriber never blocks a tool call.

export function eventMessages(refs: readonly OutboxRef[]): EventMessage[] {
  return refs.map((ref) => ({
    v: 1,
    kind: "event-publish",
    envelope: { orgId: ref.envelope.orgId, userId: ref.envelope.userId, requestId: ref.envelope.requestId },
    eventId: ref.eventId,
  }));
}

/**
 * Sends the events, never throwing: the order is already saved, and a failed
 * send loses nothing, because the rows stay unpublished in the outbox and the
 * next order in the company sends them again (src/events/outbox.ts).
 * Returns how many were queued, for the log.
 */
export async function publishAfterCommit(refs: readonly OutboxRef[]): Promise<number> {
  // Duplicates (a stuck row that is also new) cost nothing: subscribers dedupe by event ID.
  const unique = [...new Map(refs.map((r) => [r.eventId, r])).values()];
  if (unique.length === 0) return 0;
  try {
    await env.ORDER_IMPORTS.sendBatch(eventMessages(unique).map((body) => ({ body, contentType: "json" as const })));
    return unique.length;
  } catch (error) {
    const who = `org:${unique[0]!.envelope.orgId} request:${unique[0]!.envelope.requestId}`;
    console.warn(`${who} event send failed, left in the outbox: ${error instanceof Error ? error.message : String(error)}`);
    return 0;
  }
}
