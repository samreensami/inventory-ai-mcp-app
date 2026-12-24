import { z } from "zod";
import { RecoverableError, type TenantDb } from "../db/tenant";
import { createOrder } from "../sales/orders";
import { latestAllowedDate } from "../tools/create-order";
import type { ImportRow } from "./message";
import { oneLine } from "../tools/text";

// Step 12: the imports and import_rows tables (migration 0011). Every function
// runs inside a forTenant() transaction; $1 is always db.orgId.
//
// Idempotency: a CSV row is processed at most once, because import_rows has
// the primary key (org_id, import_id, row_no) and the import's row is locked
// (FOR UPDATE) for the whole batch. A message delivered twice, or retried
// after a crash, finds its rows already recorded and creates no second order.

const INSERT_IMPORT_SQL = `
  INSERT INTO imports (org_id, import_id, started_by, total_rows, batches)
  VALUES ($1, $2::uuid, $3, $4, $5)`;

// Locks the import for this transaction: batches of one import take turns, so
// two deliveries of the same message can't both see a row as new, and the
// "every row done?" check below sees every other batch's rows.
const LOCK_IMPORT_SQL = `
  SELECT status, stopped_reason, started_by FROM imports
  WHERE org_id = $1 AND import_id = $2::uuid
  FOR UPDATE`;

const DONE_ROWS_SQL = `
  SELECT row_no FROM import_rows
  WHERE org_id = $1 AND import_id = $2::uuid AND row_no = ANY($3::int[])`;

// ON CONFLICT DO NOTHING: the primary key is the last line of defence against a duplicate.
const INSERT_ROW_SQL = `
  INSERT INTO import_rows (org_id, import_id, row_no, status, order_id, error)
  VALUES ($1, $2::uuid, $3, $4, $5::bigint, $6)
  ON CONFLICT (org_id, import_id, row_no) DO NOTHING`;

const STOP_IMPORT_SQL = `
  UPDATE imports SET status = 'stopped', stopped_reason = $3, finished_at = now()
  WHERE org_id = $1 AND import_id = $2::uuid AND status = 'running'`;

const FINISH_IF_DONE_SQL = `
  UPDATE imports i SET status = 'finished', finished_at = now()
  WHERE i.org_id = $1 AND i.import_id = $2::uuid AND i.status = 'running'
    AND (SELECT count(*) FROM import_rows r WHERE r.org_id = $1 AND r.import_id = $2::uuid) >= i.total_rows`;

// The user's own imports only: started_by = $2. $3 one import or NULL for the latest, $4 how many.
const STATUS_SQL = `
  SELECT i.import_id::text AS import_id, i.status, i.stopped_reason, i.total_rows,
         to_char(i.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         count(r.row_no) FILTER (WHERE r.status = 'imported')::int AS imported,
         count(r.row_no) FILTER (WHERE r.status = 'failed')::int AS failed
  FROM imports i
  LEFT JOIN import_rows r ON r.org_id = i.org_id AND r.import_id = i.import_id
  WHERE i.org_id = $1 AND i.started_by = $2 AND ($3::uuid IS NULL OR i.import_id = $3::uuid)
  GROUP BY i.org_id, i.import_id
  ORDER BY i.created_at DESC
  LIMIT $4`;

const FAILED_ROWS_SQL = `
  SELECT row_no, error FROM import_rows
  WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed'
  ORDER BY row_no LIMIT $3`;

const FAILURE_REASONS_SQL = `
  SELECT error AS reason, count(*)::int AS rows FROM import_rows
  WHERE org_id = $1 AND import_id = $2::uuid AND status = 'failed'
  GROUP BY error ORDER BY count(*) DESC, error LIMIT 5`;

/** Every query this file runs, for the query check in test/query-check.test.ts. */
export const IMPORT_QUERIES = {
  INSERT_IMPORT_SQL,
  LOCK_IMPORT_SQL,
  DONE_ROWS_SQL,
  INSERT_ROW_SQL,
  STOP_IMPORT_SQL,
  FINISH_IF_DONE_SQL,
  STATUS_SQL,
  FAILED_ROWS_SQL,
  FAILURE_REASONS_SQL,
};

// ---------------------------------------------------------------------------
// bulk_import_orders

export async function recordImport(
  db: TenantDb,
  imp: { importId: string; startedBy: string; totalRows: number; batches: number },
): Promise<void> {
  await db.query(INSERT_IMPORT_SQL, [db.orgId, imp.importId, imp.startedBy, imp.totalRows, imp.batches]);
}

// ---------------------------------------------------------------------------
// The queue consumer

const isPlain = (text: string) => oneLine(text) === text;

/** One CSV row's values, checked again here: the tool only checked the file's shape. */
const rowSchema = z.tuple([
  z.iso.date({ error: "order_date must be a date like 2026-03-31" }),
  z.string().trim().min(1, "customer is empty").max(200, "customer is longer than 200 characters").refine(isPlain, "customer has a line break or hidden character"),
  z.string().trim().min(1, "product is empty").max(200, "product is longer than 200 characters").refine(isPlain, "product has a line break or hidden character"),
  z.string().trim().regex(/^\d{1,5}$/, "quantity must be a whole number from 1 to 10000"),
]);

type CheckedRow = { ok: true; order_date: string; customer: string; product: string; quantity: number } | { ok: false; error: string };

export function checkRow(fields: string[]): CheckedRow {
  if (fields.length !== 4) return { ok: false, error: `Expected 4 values (order_date,customer,product,quantity), found ${fields.length}.` };
  const parsed = rowSchema.safeParse(fields);
  if (!parsed.success) return { ok: false, error: `${parsed.error.issues[0]?.message ?? "invalid row"}.` };
  const [order_date, customer, product, quantityText] = parsed.data;
  const quantity = Number(quantityText);
  if (quantity < 1 || quantity > 10_000) return { ok: false, error: "quantity must be a whole number from 1 to 10000." };
  if (order_date > latestAllowedDate()) return { ok: false, error: `order_date ${order_date} is in the future.` };
  if (order_date < "2000-01-01") return { ok: false, error: `order_date ${order_date} is too far in the past.` };
  return { ok: true, order_date, customer, product, quantity };
}

/** What happened to one message, for the consumer's log line and the tests. */
export type BatchOutcome =
  | { kind: "processed"; imported: number; failed: number; skipped: number }
  | { kind: "unknown import" };

/** Error text is shown to the user; keep it short (the column allows 300). */
const short = (text: string) => (text.length > 300 ? `${text.slice(0, 297)}...` : text);

async function lockImport(db: TenantDb, importId: string, userId: string) {
  const [imp] = await db.query<{ status: string; stopped_reason: string | null; started_by: string }>(LOCK_IMPORT_SQL, [db.orgId, importId]);
  // Not this company's import (row-level security and $1 hide it), or not
  // this user's: the envelope doesn't match the import, so do nothing.
  if (!imp || imp.started_by !== userId) return null;
  return imp;
}

async function doneRows(db: TenantDb, importId: string, rows: ImportRow[]): Promise<Set<number>> {
  const done = await db.query<{ row_no: number }>(DONE_ROWS_SQL, [db.orgId, importId, rows.map((r) => r.row)]);
  return new Set(done.map((d) => d.row_no));
}

async function failRows(db: TenantDb, importId: string, rows: ImportRow[], error: string): Promise<number> {
  for (const row of rows) await db.query(INSERT_ROW_SQL, [db.orgId, importId, row.row, "failed", null, short(error)]);
  return rows.length;
}

/**
 * Imports one message's rows for the user who started the import. Each row
 * is its own SAVEPOINT: a row that fails (unknown customer, bad quantity) is
 * rolled back and recorded as failed, and the batch carries on. A database
 * failure throws, the whole batch rolls back, and the message is retried.
 */
export async function processBatch(db: TenantDb, msg: { importId: string; userId: string; rows: ImportRow[] }): Promise<BatchOutcome> {
  const imp = await lockImport(db, msg.importId, msg.userId);
  if (!imp) return { kind: "unknown import" };

  const done = await doneRows(db, msg.importId, msg.rows);
  const todo = msg.rows.filter((r) => !done.has(r.row));
  let imported = 0;
  let failed = 0;

  if (imp.status === "stopped") {
    failed = await failRows(db, msg.importId, todo, `Not imported: the import was stopped. ${imp.stopped_reason ?? ""}`.trim());
  } else if (imp.status === "running") {
    for (const row of todo) {
      const checked = checkRow(row.fields);
      if (!checked.ok) {
        failed += await failRows(db, msg.importId, [row], checked.error);
        continue;
      }
      await db.query("SAVEPOINT import_row");
      try {
        const order = await createOrder(db, {
          customer: checked.customer,
          order_date: checked.order_date,
          items: [{ product: checked.product, quantity: checked.quantity }],
        });
        await db.query(INSERT_ROW_SQL, [db.orgId, msg.importId, row.row, "imported", order.order_id, null]);
        await db.query("RELEASE SAVEPOINT import_row");
        imported++;
      } catch (error) {
        if (!(error instanceof RecoverableError)) throw error;
        await db.query("ROLLBACK TO SAVEPOINT import_row");
        failed += await failRows(db, msg.importId, [row], error.message);
      }
    }
  }
  await db.query(FINISH_IF_DONE_SQL, [db.orgId, msg.importId]);
  return { kind: "processed", imported, failed, skipped: msg.rows.length - todo.length };
}

/**
 * The user who started the import has been removed or demoted since: stop the
 * import with the reason, and record this message's rows as not imported.
 * Writes no order. Later messages find it stopped and do the same.
 */
export async function stopImport(
  db: TenantDb,
  msg: { importId: string; userId: string; rows: ImportRow[] },
  reason: string,
): Promise<BatchOutcome> {
  const imp = await lockImport(db, msg.importId, msg.userId);
  if (!imp) return { kind: "unknown import" };
  await db.query(STOP_IMPORT_SQL, [db.orgId, msg.importId, short(reason)]);
  const done = await doneRows(db, msg.importId, msg.rows);
  const todo = msg.rows.filter((r) => !done.has(r.row));
  const failed = await failRows(db, msg.importId, todo, `Not imported: the import was stopped. ${reason}`);
  return { kind: "processed", imported: 0, failed, skipped: msg.rows.length - todo.length };
}

/**
 * The dead-letter queue's consumer: a message ran out of retries, so record
 * its unprocessed rows as failed. The import can then finish instead of
 * waiting forever. Writes no order.
 */
export async function failDeadBatch(
  db: TenantDb,
  msg: { importId: string; userId: string; rows: ImportRow[] },
  attempts: number,
): Promise<BatchOutcome> {
  const imp = await lockImport(db, msg.importId, msg.userId);
  if (!imp) return { kind: "unknown import" };
  const done = await doneRows(db, msg.importId, msg.rows);
  const todo = msg.rows.filter((r) => !done.has(r.row));
  const failed = await failRows(
    db,
    msg.importId,
    todo,
    `Not imported: the server could not process this row's batch after ${attempts} tries. Import this row again later.`,
  );
  await db.query(FINISH_IF_DONE_SQL, [db.orgId, msg.importId]);
  return { kind: "processed", imported: 0, failed, skipped: msg.rows.length - todo.length };
}

// ---------------------------------------------------------------------------
// get_import_status

export interface ImportSummary extends Record<string, unknown> {
  import_id: string;
  status: "running" | "finished" | "stopped";
  stopped_reason: string | null;
  started_at: string;
  total_rows: number;
  imported: number;
  failed: number;
  pending: number;
  finished: boolean;
}

export interface ImportDetail extends ImportSummary {
  /** The first failed rows, in row order. */
  failed_rows: { row: number; reason: string }[];
  /** The most common reasons, when there are more failures than failed_rows shows. */
  failure_reasons: { reason: string; rows: number }[];
}

function summary(row: Record<string, unknown>): ImportSummary {
  const total = Number(row.total_rows);
  const imported = Number(row.imported);
  const failed = Number(row.failed);
  const status = row.status as ImportSummary["status"];
  return {
    import_id: String(row.import_id),
    status,
    stopped_reason: (row.stopped_reason as string | null) ?? null,
    started_at: String(row.started_at),
    total_rows: total,
    imported,
    failed,
    pending: Math.max(0, total - imported - failed),
    // A stopped import is over even while its last messages are still being marked failed.
    finished: status !== "running",
  };
}

/** One of the caller's imports with its first failures, or null if it isn't theirs (or doesn't exist). */
export async function importStatus(db: TenantDb, userId: string, importId: string, maxFailures: number): Promise<ImportDetail | null> {
  const [row] = await db.query(STATUS_SQL, [db.orgId, userId, importId, 1]);
  if (!row) return null;
  const base = summary(row);
  const failedRows = base.failed > 0 ? await db.query<{ row_no: number; error: string }>(FAILED_ROWS_SQL, [db.orgId, importId, maxFailures]) : [];
  const reasons = base.failed > maxFailures ? await db.query<{ reason: string; rows: number }>(FAILURE_REASONS_SQL, [db.orgId, importId]) : [];
  return {
    ...base,
    failed_rows: failedRows.map((f) => ({ row: f.row_no, reason: f.error })),
    failure_reasons: reasons,
  };
}

/** The caller's latest imports, newest first. */
export async function latestImports(db: TenantDb, userId: string, limit: number): Promise<ImportSummary[]> {
  return (await db.query(STATUS_SQL, [db.orgId, userId, null, limit])).map(summary);
}
