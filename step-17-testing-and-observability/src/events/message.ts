import { z } from "zod";
import { IMPORT_DLQ, IMPORT_QUEUE } from "../imports/message";

// Step 15: one "publish this event" queue message. It travels on this step's
// own queue (learn-mcp-step-17-order-imports), beside the import batches; the
// consumer tells them apart by `kind`. It carries only the event's ID and the
// tenant envelope: the consumer reads the event itself from the outbox, in
// the company's own database, so a message can't invent an event.

export const EVENT_QUEUE = IMPORT_QUEUE;
export const EVENT_DLQ = IMPORT_DLQ;

export const eventMessageSchema = z.strictObject({
  v: z.literal(1),
  kind: z.literal("event-publish"),
  envelope: z.strictObject({ orgId: z.string().min(1).max(200), userId: z.string().min(1).max(200), requestId: z.uuid() }),
  eventId: z.uuid(),
});

export type EventMessage = z.infer<typeof eventMessageSchema>;

/** True for a body that says it is an event message (it is still validated in full later). */
export function isEventMessage(body: unknown): boolean {
  return typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "event-publish";
}
