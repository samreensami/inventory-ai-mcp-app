import { z } from "zod";
import { RecoverableError, type TenantDb } from "../db/tenant";

// Step 13: the report_runs, report_parts and reports tables (migration 0012).
// Every function runs inside a forTenant() transaction; $1 is always db.orgId.
//
// Idempotency, step by step (a Workflow step may run more than once):
//   recordRun        plain INSERT, called once by start_sales_report.
//   readOrdersPage   reads ONE page by keyset, upserts that page's totals on
//                    (org_id, run_id, page_no): a rerun overwrites its own row.
//   saveReport       recomputes the totals from the saved pages and upserts the
//                    report on (org_id, run_id): a rerun leaves one, equal row.
//   publishReport    sets published_at only where it is still NULL, and
//                    changes the run only while it is awaiting approval.
//   endRun           changes a run only while it hasn't ended yet.

/** Orders read per page step. Small enough for one 5 s statement; a year of a big customer is a few dozen pages. */
export const PAGE_SIZE = 500;
/** How many of each list the report keeps (the full list stays in report_parts). */
export const TOP_N = 10;

export const RUN_STATUSES = ["running", "awaiting_approval", "published", "refused", "expired", "failed"] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
export const ENDED: readonly RunStatus[] = ["published", "refused", "expired", "failed"];

/** Where the next page starts: the last order read, by (date, id). Small, so it can pass between steps. */
export const pageCursorSchema = z.strictObject({ d: z.iso.date(), i: z.string().regex(/^\d{1,18}$/) });
export type PageCursor = z.infer<typeof pageCursorSchema>;

/** What a page step returns: a reference, never the rows. */
export interface PageRef {
  page: number;
  orders: number;
  next: PageCursor | null;
}

const INSERT_RUN_SQL = `
  INSERT INTO report_runs (org_id, run_id, started_by, period_from, period_to)
  VALUES ($1, $2::uuid, $3, $4::date, $5::date)`;

// The run, locked for this transaction, so two copies of a step take turns.
const LOCK_RUN_SQL = `
  SELECT status, started_by, to_char(period_from, 'YYYY-MM-DD') AS period_from, to_char(period_to, 'YYYY-MM-DD') AS period_to
  FROM report_runs
  WHERE org_id = $1 AND run_id = $2::uuid
  FOR UPDATE`;

const SET_STEP_SQL = `
  UPDATE report_runs SET current_step = $3, updated_at = now()
  WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_approval')`;

// One page of the period's orders, oldest first, strictly after the cursor.
const PAGE_ORDERS_SQL = `
  SELECT o.order_id::text AS order_id, to_char(o.order_date, 'YYYY-MM-DD') AS order_date
  FROM orders o
  WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $3::date
    AND ($4::date IS NULL OR (o.order_date, o.order_id) > ($4::date, $5::bigint))
  ORDER BY o.order_date, o.order_id
  LIMIT $6`;

// That page's totals. Each order is in exactly one page and one month, so
// adding the pages' numbers later gives exact totals.
const PAGE_BY_MONTH_SQL = `
  SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders,
         coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::float8 AS revenue
  FROM orders o
  LEFT JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_id = ANY($2::bigint[])
  GROUP BY 1 ORDER BY 1`;

const PAGE_BY_PRODUCT_SQL = `
  SELECT p.name AS product, sum(i.quantity)::int AS quantity, sum(i.quantity * i.unit_price)::numeric(14,2)::float8 AS revenue
  FROM order_items i
  JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
  WHERE i.org_id = $1 AND i.order_id = ANY($2::bigint[])
  GROUP BY p.name`;

const PAGE_BY_CUSTOMER_SQL = `
  SELECT c.name AS customer, count(DISTINCT o.order_id)::int AS orders,
         coalesce(sum(i.quantity * i.unit_price), 0)::numeric(14,2)::float8 AS revenue
  FROM orders o
  JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  LEFT JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
  WHERE o.org_id = $1 AND o.order_id = ANY($2::bigint[])
  GROUP BY c.name`;

const UPSERT_PART_SQL = `
  INSERT INTO report_parts (org_id, run_id, page_no, orders, revenue, by_month, by_product, by_customer)
  VALUES ($1, $2::uuid, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb)
  ON CONFLICT (org_id, run_id, page_no) DO UPDATE
  SET orders = EXCLUDED.orders, revenue = EXCLUDED.revenue, by_month = EXCLUDED.by_month,
      by_product = EXCLUDED.by_product, by_customer = EXCLUDED.by_customer, read_at = now()`;

// Adds up the saved pages and upserts the one report for this run.
const UPSERT_REPORT_SQL = `
  WITH parts AS (
    SELECT * FROM report_parts WHERE org_id = $1 AND run_id = $2::uuid
  ),
  month_totals AS (
    SELECT m.month, sum(m.orders)::int AS orders, sum(m.revenue)::numeric(14,2) AS revenue
    FROM parts CROSS JOIN LATERAL jsonb_to_recordset(parts.by_month) AS m(month text, orders int, revenue numeric)
    GROUP BY m.month
  ),
  product_totals AS (
    SELECT x.product, sum(x.quantity)::int AS quantity, sum(x.revenue)::numeric(14,2) AS revenue
    FROM parts CROSS JOIN LATERAL jsonb_to_recordset(parts.by_product) AS x(product text, quantity int, revenue numeric)
    GROUP BY x.product ORDER BY 3 DESC, 1 LIMIT $3
  ),
  customer_totals AS (
    SELECT x.customer, sum(x.orders)::int AS orders, sum(x.revenue)::numeric(14,2) AS revenue
    FROM parts CROSS JOIN LATERAL jsonb_to_recordset(parts.by_customer) AS x(customer text, orders int, revenue numeric)
    GROUP BY x.customer ORDER BY 3 DESC, 1 LIMIT $3
  )
  INSERT INTO reports (org_id, run_id, started_by, period_from, period_to, orders, revenue, by_month, top_products, top_customers)
  SELECT r.org_id, r.run_id, r.started_by, r.period_from, r.period_to,
         coalesce((SELECT sum(orders) FROM parts), 0)::int,
         coalesce((SELECT sum(revenue) FROM parts), 0),
         coalesce((SELECT jsonb_agg(jsonb_build_object('month', month, 'orders', orders, 'revenue', revenue) ORDER BY month) FROM month_totals), '[]'),
         coalesce((SELECT jsonb_agg(jsonb_build_object('product', product, 'quantity', quantity, 'revenue', revenue) ORDER BY revenue DESC, product) FROM product_totals), '[]'),
         coalesce((SELECT jsonb_agg(jsonb_build_object('customer', customer, 'orders', orders, 'revenue', revenue) ORDER BY revenue DESC, customer) FROM customer_totals), '[]')
  FROM report_runs r
  WHERE r.org_id = $1 AND r.run_id = $2::uuid
  ON CONFLICT (org_id, run_id) DO UPDATE
  SET orders = EXCLUDED.orders, revenue = EXCLUDED.revenue, by_month = EXCLUDED.by_month,
      top_products = EXCLUDED.top_products, top_customers = EXCLUDED.top_customers, updated_at = now()
  RETURNING orders, revenue::float8 AS revenue`;

const AWAIT_APPROVAL_SQL = `
  UPDATE report_runs SET status = 'awaiting_approval', current_step = 'wait for approval', updated_at = now()
  WHERE org_id = $1 AND run_id = $2::uuid AND status = 'running'`;

const PUBLISH_REPORT_SQL = `
  UPDATE reports SET published_at = now(), published_by = $3, updated_at = now()
  WHERE org_id = $1 AND run_id = $2::uuid AND published_at IS NULL`;

const PUBLISH_RUN_SQL = `
  UPDATE report_runs SET status = 'published', current_step = 'done', approved_by = $3, updated_at = now(), finished_at = now()
  WHERE org_id = $1 AND run_id = $2::uuid AND status = 'awaiting_approval'`;

// Step 14: cancels a run that hasn't ended yet. Stored as 'refused' with the
// step 'cancelled', because step 13 (deployed, on the same tables) knows only
// its own six statuses; tasks/get reads the step and reports "cancelled".
const CANCEL_RUN_SQL = `
  UPDATE report_runs SET status = 'refused', error = $3, current_step = 'cancelled', updated_at = now(), finished_at = now()
  WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_approval')`;

// Ends a run that hasn't ended yet, with a reason. An ended run stays as it was.
const END_RUN_SQL = `
  UPDATE report_runs SET status = $3, error = $4, current_step = 'done', updated_at = now(), finished_at = now()
  WHERE org_id = $1 AND run_id = $2::uuid AND status IN ('running', 'awaiting_approval')`;

// The company's runs: $2 one run or NULL for the latest, $3 how many.
const STATUS_SQL = `
  SELECT r.run_id::text AS run_id, r.status, r.current_step, r.error, r.started_by, r.approved_by,
         to_char(r.period_from, 'YYYY-MM-DD') AS period_from, to_char(r.period_to, 'YYYY-MM-DD') AS period_to,
         to_char(r.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS started_at,
         to_char(r.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at,
         (SELECT coalesce(sum(x.orders), 0)::int FROM report_parts x WHERE x.org_id = r.org_id AND x.run_id = r.run_id) AS orders_read,
         p.orders AS report_orders, p.revenue::float8 AS report_revenue, p.by_month, p.top_products, p.top_customers,
         to_char(p.published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
  FROM report_runs r
  LEFT JOIN reports p ON p.org_id = r.org_id AND p.run_id = r.run_id
  WHERE r.org_id = $1 AND ($2::uuid IS NULL OR r.run_id = $2::uuid)
  ORDER BY r.created_at DESC
  LIMIT $3`;

/** Every query this file runs, for the query check in test/query-check.test.ts. */
export const REPORT_QUERIES = {
  INSERT_RUN_SQL,
  LOCK_RUN_SQL,
  SET_STEP_SQL,
  PAGE_ORDERS_SQL,
  PAGE_BY_MONTH_SQL,
  PAGE_BY_PRODUCT_SQL,
  PAGE_BY_CUSTOMER_SQL,
  UPSERT_PART_SQL,
  UPSERT_REPORT_SQL,
  AWAIT_APPROVAL_SQL,
  PUBLISH_REPORT_SQL,
  PUBLISH_RUN_SQL,
  END_RUN_SQL,
  CANCEL_RUN_SQL,
  STATUS_SQL,
};

interface LockedRun extends Record<string, unknown> {
  status: RunStatus;
  started_by: string;
  period_from: string;
  period_to: string;
}

/** The run, locked. A run that isn't this company's looks the same as one that doesn't exist. */
async function lockRun(db: TenantDb, runId: string): Promise<LockedRun> {
  const [run] = await db.query<LockedRun>(LOCK_RUN_SQL, [db.orgId, runId]);
  if (!run) throw new RecoverableError(`No report run ${runId} was found in this company.`);
  return run;
}

// ---------------------------------------------------------------------------
// start_sales_report

export async function recordRun(db: TenantDb, run: { runId: string; startedBy: string; from: string; to: string }): Promise<void> {
  await db.query(INSERT_RUN_SQL, [db.orgId, run.runId, run.startedBy, run.from, run.to]);
}

// ---------------------------------------------------------------------------
// The Workflow's steps

/** Reads one page of orders and saves only its totals. Returns a small reference. */
export async function readOrdersPage(
  db: TenantDb,
  args: { runId: string; page: number; after: PageCursor | null; stepName: string },
): Promise<PageRef> {
  const run = await lockRun(db, args.runId);
  // A run that has already ended (say, refused) reads nothing more.
  if (run.status !== "running") return { page: args.page, orders: 0, next: null };
  await db.query(SET_STEP_SQL, [db.orgId, args.runId, args.stepName]);

  const rows = await db.query<{ order_id: string; order_date: string }>(PAGE_ORDERS_SQL, [
    db.orgId, run.period_from, run.period_to, args.after?.d ?? null, args.after?.i ?? null, PAGE_SIZE,
  ]);
  const ids = rows.map((r) => r.order_id);
  const [byMonth, byProduct, byCustomer] = ids.length
    ? await Promise.all([
        db.query(PAGE_BY_MONTH_SQL, [db.orgId, ids]),
        db.query(PAGE_BY_PRODUCT_SQL, [db.orgId, ids]),
        db.query(PAGE_BY_CUSTOMER_SQL, [db.orgId, ids]),
      ])
    : [[], [], []];
  const revenue = (byMonth as { revenue: number }[]).reduce((sum, m) => sum + m.revenue, 0);
  await db.query(UPSERT_PART_SQL, [
    db.orgId, args.runId, args.page, ids.length, revenue.toFixed(2),
    JSON.stringify(byMonth), JSON.stringify(byProduct), JSON.stringify(byCustomer),
  ]);

  const last = rows.at(-1);
  // A short page is the last one.
  const next = last && rows.length === PAGE_SIZE ? { d: last.order_date, i: last.order_id } : null;
  return { page: args.page, orders: ids.length, next };
}

/** Adds up the pages into the run's one report and puts the run in "awaiting approval". */
export async function saveReport(db: TenantDb, runId: string): Promise<{ orders: number; revenue: number } | null> {
  const run = await lockRun(db, runId);
  if (run.status !== "running" && run.status !== "awaiting_approval") return null;
  await db.query(SET_STEP_SQL, [db.orgId, runId, "compute totals"]);
  const [totals] = await db.query<{ orders: number; revenue: number }>(UPSERT_REPORT_SQL, [db.orgId, runId, TOP_N]);
  await db.query(AWAIT_APPROVAL_SQL, [db.orgId, runId]);
  return totals ?? { orders: 0, revenue: 0 };
}

/** Marks the step the run is on, for get_report_status. */
export async function setStep(db: TenantDb, runId: string, stepName: string): Promise<void> {
  await db.query(SET_STEP_SQL, [db.orgId, runId, stepName]);
}

/** Publishes the report. True if it is published now (or already was). */
export async function publishReport(db: TenantDb, runId: string, approverId: string): Promise<boolean> {
  const run = await lockRun(db, runId);
  if (run.status === "published") return true;
  if (run.status !== "awaiting_approval") return false;
  await db.query(PUBLISH_REPORT_SQL, [db.orgId, runId, approverId]);
  await db.query(PUBLISH_RUN_SQL, [db.orgId, runId, approverId]);
  return true;
}

/** Ends a run that is still going, as refused, expired or failed, with a reason the user will read. */
export async function endRun(db: TenantDb, runId: string, status: "refused" | "expired" | "failed", reason: string): Promise<void> {
  await db.query(END_RUN_SQL, [db.orgId, runId, status, reason.slice(0, 500)]);
}

/** Cancels a run that is still going, with a reason the user will read. True if it was cancelled now. */
export async function cancelRun(db: TenantDb, runId: string, reason: string): Promise<boolean> {
  const rows = await db.query(`${CANCEL_RUN_SQL} RETURNING run_id`, [db.orgId, runId, reason.slice(0, 500)]);
  return rows.length > 0;
}

// ---------------------------------------------------------------------------
// get_report_status and approve_report

export interface RunRow extends Record<string, unknown> {
  run_id: string;
  status: RunStatus;
  current_step: string;
  error: string | null;
  started_by: string;
  approved_by: string | null;
  period_from: string;
  period_to: string;
  started_at: string;
  updated_at: string;
  /** Orders read so far, from the saved pages: the task's progress. */
  orders_read: number;
  report_orders: number | null;
  report_revenue: number | null;
  by_month: { month: string; orders: number; revenue: number }[] | null;
  top_products: { product: string; quantity: number; revenue: number }[] | null;
  top_customers: { customer: string; orders: number; revenue: number }[] | null;
  published_at: string | null;
}

/** One run of the caller's company, or null (also for another company's run: same answer). */
export async function findRun(db: TenantDb, runId: string): Promise<RunRow | null> {
  const [row] = await db.query<RunRow>(STATUS_SQL, [db.orgId, runId, 1]);
  return row ?? null;
}

/** The company's latest runs. */
export async function latestRuns(db: TenantDb, limit: number): Promise<RunRow[]> {
  return db.query<RunRow>(STATUS_SQL, [db.orgId, null, limit]);
}
