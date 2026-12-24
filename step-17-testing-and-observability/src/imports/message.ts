import { z } from "zod";
import { optionalTraceRef } from "../trace";

// Step 12: the shape of one order-import queue message, and the limits every
// part of the import shares (the tool, the consumer and the tests).

/** The queue the tool sends to, and the dead-letter queue its failures end up in. */
export const IMPORT_QUEUE = "learn-mcp-step-17-order-imports";
export const IMPORT_DLQ = "learn-mcp-step-17-order-imports-dlq";

/** Rows per queue message: one message is one database transaction in the consumer. */
export const BATCH_SIZE = 50;
/** The most rows one import may have. The CSV travels inside the tool call, through the model's context. */
export const MAX_ROWS = 1000;
/** The most characters of CSV one call may send (about 100 KB). */
export const MAX_CSV_CHARS = 100_000;
/** The CSV's header, in this order. */
export const CSV_COLUMNS = ["order_date", "customer", "product", "quantity"] as const;

/**
 * One message: up to 50 CSV rows of one import, in the tenant envelope
 * (src/tenant/names.ts). The consumer re-checks the envelope before it writes
 * (src/tenant/envelope.ts), so the company and user here are never trusted as
 * they are, and the rows are validated again, one by one.
 */
export const importMessageSchema = z.strictObject({
  v: z.literal(1),
  kind: z.literal("order-import-batch"),
  envelope: z.strictObject({ orgId: z.string().min(1).max(200), userId: z.string().min(1).max(200), requestId: z.uuid() }),
  importId: z.uuid(),
  rows: z
    .array(
      z.strictObject({
        row: z.number().int().min(1).max(MAX_ROWS),
        // Raw CSV fields; the consumer checks them (src/imports/store.ts).
        fields: z.array(z.string().max(1000)).max(20),
      }),
    )
    .min(1)
    .max(BATCH_SIZE),
  // Step 17: which trace sent it. Optional: a message queued before this version has none.
  trace: optionalTraceRef,
});

export type ImportMessage = z.infer<typeof importMessageSchema>;
export type ImportRow = ImportMessage["rows"][number];
