import { DatabaseUnavailableError, findPlacement, forTenant } from "../db/tenant";
import { recheckEnvelope } from "../tenant/envelope";
import { type ImportMessage, importMessageSchema } from "./message";
import { handleEventMessage } from "../events/consumer";
import { isEventMessage } from "../events/message";
import { type BatchOutcome, failDeadBatch, processBatch, stopImport } from "./store";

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
// Like src/index.ts, this is where a tenant is resolved (from the message's
// envelope, re-checked now), so it may look up placements itself.

/** Who may import orders: every member, as for create_order. Re-checked per message. */
const MAY_IMPORT = ["admin", "member"] as const;

/** Waits longer after each failed try: 30 s, 60 s, 120 s... */
const backoff = (attempts: number) => Math.min(30 * 2 ** Math.max(0, attempts - 1), 600);

function log(msg: ImportMessage | undefined, text: string): void {
  // The company, import and request only: never row values (book lesson 19.10).
  const who = msg ? `org:${msg.envelope.orgId} request:${msg.envelope.requestId} import:${msg.importId}` : "org:- request:-";
  console.log(`${who} ${text}`);
}

function describe(outcome: BatchOutcome): string {
  return outcome.kind === "processed"
    ? `imported ${outcome.imported}, failed ${outcome.failed}, already done ${outcome.skipped}`
    : "no matching import for this company and user; message dropped";
}

/** One message from the order-imports queue. */
async function handleImport(message: Message): Promise<void> {
  const parsed = importMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    log(undefined, "malformed import message dropped");
    return message.ack();
  }
  const msg = parsed.data;
  const work = { importId: msg.importId, userId: msg.envelope.userId, rows: msg.rows };

  // Authority at run time: the CURRENT membership, role and placement, not
  // what was true when the import started.
  const check = await recheckEnvelope(msg.envelope, MAY_IMPORT);
  if (!check.ok) {
    if (check.reason === "database unavailable") return message.retry({ delaySeconds: backoff(message.attempts) });
    if (check.reason !== "membership revoked" && check.reason !== "role no longer allowed") {
      log(msg, `refused (${check.reason}); message dropped`);
      return message.ack();
    }
    // Removed or demoted: write no order, but stop the import and record why,
    // in the company's own database, so the user can see what happened.
    try {
      const placement = await findPlacement(msg.envelope.orgId, msg.envelope.requestId);
      if (!placement) {
        log(msg, "refused and company has no placement; message dropped");
        return message.ack();
      }
      const scope = { orgId: msg.envelope.orgId, databaseBinding: placement.databaseBinding, requestId: msg.envelope.requestId };
      const outcome = await forTenant(scope, (db) => stopImport(db, work, `${check.detail} (${check.reason})`));
      log(msg, `stopped: ${check.reason}; ${describe(outcome)}`);
      return message.ack();
    } catch (error) {
      if (error instanceof DatabaseUnavailableError) return message.retry({ delaySeconds: backoff(message.attempts) });
      throw error;
    }
  }

  try {
    const outcome = await forTenant(check.tenant, (db) => processBatch(db, work));
    log(msg, describe(outcome));
    message.ack();
  } catch (error) {
    // The whole batch rolled back; the rows already recorded make the retry safe.
    if (error instanceof DatabaseUnavailableError) return message.retry({ delaySeconds: backoff(message.attempts) });
    throw error;
  }
}

/** One message from the dead-letter queue: it ran out of retries on the main queue. */
async function handleDeadLetter(message: Message): Promise<void> {
  const parsed = importMessageSchema.safeParse(message.body);
  if (!parsed.success) {
    log(undefined, "malformed dead-letter message dropped");
    return message.ack();
  }
  const msg = parsed.data;
  const work = { importId: msg.importId, userId: msg.envelope.userId, rows: msg.rows };
  try {
    // Only marks rows failed, writes no order, so it needs the placement but not
    // the user's current role. lockImport still checks the import belongs to
    // this company and was started by this user.
    const placement = await findPlacement(msg.envelope.orgId, msg.envelope.requestId);
    if (!placement) {
      log(msg, "dead letter for a company with no placement; dropped");
      return message.ack();
    }
    const scope = { orgId: msg.envelope.orgId, databaseBinding: placement.databaseBinding, requestId: msg.envelope.requestId };
    // The main queue's tries (max_retries 3, so 4) are not in this message's attempts; say "several".
    const outcome = await forTenant(scope, (db) => failDeadBatch(db, work, 4));
    log(msg, `dead letter: ${describe(outcome)}`);
    message.ack();
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) return message.retry({ delaySeconds: backoff(message.attempts) });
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
      if (isEventMessage(message.body)) await handleEventMessage(message, deadLetter);
      else await (deadLetter ? handleDeadLetter(message) : handleImport(message));
    } catch (error) {
      console.error(`import message ${message.id} failed:`, error instanceof Error ? error.message : String(error));
      message.retry({ delaySeconds: backoff(message.attempts) });
    }
  }
}
