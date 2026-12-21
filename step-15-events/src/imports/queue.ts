import { env } from "cloudflare:workers";
import type { TenantEnvelope } from "../tenant/names";
import { BATCH_SIZE, type ImportMessage, type ImportRow } from "./message";

// Step 12: the producer. The only code that sends to the ORDER_IMPORTS queue.

/** Splits rows into messages of BATCH_SIZE (50), each carrying the tenant envelope. */
export function importMessages(envelope: TenantEnvelope, importId: string, rows: ImportRow[]): ImportMessage[] {
  const messages: ImportMessage[] = [];
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    messages.push({
      v: 1,
      kind: "order-import-batch",
      envelope: { orgId: envelope.orgId, userId: envelope.userId, requestId: envelope.requestId },
      importId,
      rows: rows.slice(i, i + BATCH_SIZE),
    });
  }
  return messages;
}

/**
 * Sends every message in one sendBatch call: at most 20 messages (1,000 rows
 * / 50) and about 100 KB, inside the queue's limits of 100 messages and
 * 256 KB per call. It either accepts them all or throws.
 */
export async function sendImportMessages(messages: ImportMessage[]): Promise<void> {
  await env.ORDER_IMPORTS.sendBatch(messages.map((body) => ({ body, contentType: "json" as const })));
}
