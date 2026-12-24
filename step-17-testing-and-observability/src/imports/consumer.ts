import { type LogFields, logLine } from "../log";
import { DatabaseUnavailableError, forTenant } from "../db/tenant";
import { recheckEnvelope } from "../tenant/envelope";
import { NO_PLACEMENT, runAsService } from "../tenant/service";
import { type TraceSpan, inSpan } from "../trace";
import { type ImportMessage, importMessageSchema } from "./message";
import { handleEventMessage } from "../events/consumer";
import { isEventMessage } from "../events/message";
import { type BatchOutcome, processBatch } from "./store";

// Step 12: the queue consumers, run by queue() in src/index.ts, in the same
// Worker that serves /mcp.
//
// Each message is acked or retried on its own, so one bad message never makes
// the other nine in its batch run again. The rule:
//   retry  the database didn't answer: trying again later may work.
//   ack    everything else: done, a row-level failure (recorded on the row),
//          or a message that can never succeed (malformed, unknown import).
//          Retrying those would only push them to the dead-letter queue.
//
// Orders are written for the PERSON who started the import, whose rights are
// re-checked per message. Recording why rows were NOT written is done as the
// "import-cleanup" service, which can't write an order (src/tenant/service.ts).

/** Who may import orders: every member, as for create_order. Re-checked per message. */
const MAY_IMPORT = ["admin", "member"] as const;

/** Waits longer after each failed try: 30 s, 60 s, 120 s... */
const backoff = (attempts: number) => Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);

function log(msg: ImportMessage | undefined, result: string, more: LogFields = {}): void {
  // The company, import, request and counts only: never row values (book lesson 19.10).
  logLine("info", "import_message", { orgId: msg?.envelope.orgId, requestId: msg?.envelope.requestId, importId: msg?.importId, result, ...more });
}

/** The counts of a batch, or that no import of this company and user matched it (so it was dropped). */
function describe(outcome: BatchOutcome): LogFields {
  return outcome.kind === "processed" ? { imported: outcome.imported, failed: outcome.failed, skipped: outcome.skipped } : { matched: false };
}

/** The database didn't answer: put the message back, and say so, or a slow import looks like a lost one. */
function retryLater(message: Message, msg: ImportMessage): void {
  log(msg, "retry", { attempt: message.attempts });
  message.retry({ delaySeconds: backoff(message.attempts) });
}

/** Step 17: ties the message's span to its company, request and import, and to the trace that sent it. */
function describeSpan(span: TraceSpan, msg: ImportMessage): void {
  span.set({ "org.id": msg.envelope.orgId, "request.id": msg.envelope.requestId, "import.id": msg.importId, "import.rows": msg.rows.length });
  span.link(msg.trace);
}

/** One message from the order-imports queue. */
async function handleImport(message: Message, span: TraceSpan): Promise<void> {
  const parsed = importMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    log(undefined, "malformed");
    return message.ack();
  }
  const msg = parsed.data;
  describeSpan(span, msg);
  const work = { importId: msg.importId, userId: msg.envelope.userId, rows: msg.rows };

  // Authority at run time: the CURRENT membership, role and placement, not
  // what was true when the import started.
  const check = await recheckEnvelope(msg.envelope, MAY_IMPORT);
  if (!check.ok) {
    if (check.reason === "database unavailable") return retryLater(message, msg);
    if (check.reason !== "membership revoked" && check.reason !== "role no longer allowed") {
      log(msg, "refused", { reason: check.reason });
      return message.ack();
    }
    // Removed or demoted: write no order, but stop the import and record why,
    // in the company's own database, so the user can see what happened.
    try {
      const outcome = await runAsService("import-cleanup", "stopImport", msg.envelope, work, `${check.detail} (${check.reason})`);
      if (outcome === NO_PLACEMENT) {
        log(msg, "no_placement", { reason: check.reason });
        return message.ack();
      }
      log(msg, "stopped", { reason: check.reason, ...describe(outcome) });
      return message.ack();
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) return retryLater(message, msg);
      throw error;
    }
  }

  try {
    const outcome = await forTenant(check.tenant, (db) => processBatch(db, work));
    log(msg, "processed", describe(outcome));
    message.ack();
  } catch (error) {
    // The whole batch rolled back; the rows already recorded make the retry safe.
    if (error instanceof DatabaseUnavailableError) return retryLater(message, msg);
    throw error;
  }
}

/** One message from the dead-letter queue: it ran out of retries on the main queue. */
async function handleDeadLetter(message: Message, span: TraceSpan): Promise<void> {
  const parsed = importMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    log(undefined, "malformed", { deadLetter: true });
    return message.ack();
  }
  const msg = parsed.data;
  describeSpan(span, msg);
  const work = { importId: msg.importId, userId: msg.envelope.userId, rows: msg.rows };
  try {
    // Only marks rows failed and writes no order, so it runs as a service, with
    // no need of the user's current role. lockImport still checks the import belongs to
    // this company and was started by this user.
    // The main queue's tries (max_retries 3, so 4) are not in this message's attempts; say "several".
    const outcome = await runAsService("import-cleanup", "failDeadBatch", msg.envelope, work, 4);
    if (outcome === NO_PLACEMENT) {
      log(msg, "no_placement", { deadLetter: true });
      return message.ack();
    }
    log(msg, "dead_letter", describe(outcome));
    message.ack();
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) return retryLater(message, msg);
    throw error;
  }
}

/**
 * Handles one batch from either queue, one message at a time. A message whose
 * handler throws (a bug, not a database outage) is retried, and after its
 * retries it goes to the dead-letter queue: it is never silently lost.
 */
export async function handleQueueBatch(batch: MessageBatch, deadLetter: boolean): Promise<void> {
  for (const message of batch.messages) {
    try {
      // Step 15: the same queue also carries "publish this event" messages.
      const isEvent = isEventMessage(message.body);
      const facts = { "message.kind": isEvent ? "event-publish" : "order-import-batch", "message.id": message.id, "message.attempt": message.attempts, "message.dead_letter": deadLetter };
      await inSpan("queue.message", facts, async (span) => {
        if (isEvent) await handleEventMessage(message, deadLetter, span);
        else await (deadLetter ? handleDeadLetter(message, span) : handleImport(message, span));
      });
    } catch (error) {
      logLine("error", "queue_message_crashed", { messageId: message.id, attempt: message.attempts, deadLetter }, error);
      message.retry({ delaySeconds: backoff(message.attempts) });
    }
  }
}
