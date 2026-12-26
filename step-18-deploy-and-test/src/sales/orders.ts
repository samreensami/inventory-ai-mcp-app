import { z } from "zod";
import { RecoverableError, type TenantDb } from "../db/tenant";

// Orders: list them a page at a time, and create one. Every function runs
// inside the caller's forTenant() transaction; $1 is always db.orgId.

// ---------------------------------------------------------------------------
// list_orders

export interface OrderFilters {
  from?: string | undefined;
  to?: string | undefined;
  customer?: string | undefined;
  product?: string | undefined;
}

export interface OrderRow extends Record<string, unknown> {
  order_id: string;
  order_no: string;
  order_date: string;
  customer: string;
  lines: number;
  total: number;
}

export interface OrderPage {
  orders: OrderRow[];
  /** Pass back as `cursor` for the next page; null when this is the last page. */
  next_cursor: string | null;
  /** All orders matching the filters (every page), so the model can summarize without paging. */
  matching: { orders: number; revenue: number };
}

/**
 * Keyset pagination: the cursor is the last order's (date, id), and the next
 * page starts strictly after it in the same order (newest first). Unlike
 * OFFSET, it never skips or repeats an order when one is added between pages,
 * and the database jumps straight to the spot through the (org_id, order_date)
 * index instead of counting past every earlier row.
 *
 * The cursor also carries a fingerprint of the filters, so a cursor from one
 * question can't be used with different filters by mistake. It isn't secret
 * or signed: changing it can only move within the caller's own rows, because
 * row-level security and $1 still apply.
 */
const cursorSchema = z.object({
  v: z.literal(1),
  d: z.iso.date(),
  i: z.string().regex(/^\d{1,18}$/),
  f: z.string().regex(/^[0-9a-f]{8}$/),
});
type Cursor = z.infer<typeof cursorSchema>;

/**
 * A short hash (FNV-1a) of the filters. It catches a mix-up, not an attack
 * (see above), so it needn't be cryptographic. The filters themselves would
 * break the cursor: btoa() refuses letters outside Latin-1, such as Urdu ones.
 */
export function fingerprint(filters: OrderFilters): string {
  const text = JSON.stringify([filters.from ?? null, filters.to ?? null, filters.customer?.toLowerCase() ?? null, filters.product?.toLowerCase() ?? null]);
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(text)) hash = Math.imul(hash ^ byte, 0x01000193);
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function encodeCursor(cursor: Cursor): string {
  return btoa(JSON.stringify(cursor)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCursor(text: string, filters: OrderFilters): Cursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(atob(text.replaceAll("-", "+").replaceAll("_", "/")));
  } catch {
    parsed = null;
  }
  const cursor = cursorSchema.safeParse(parsed);
  if (!cursor.success) {
    throw new RecoverableError("That cursor isn't valid. Call list_orders again without a cursor to start from the first page.");
  }
  if (cursor.data.f !== fingerprint(filters)) {
    throw new RecoverableError(
      "That cursor belongs to a list with different filters. Use the same from, to, customer and product as the call " +
        "that returned it, or call again without a cursor to start over.",
    );
  }
  return cursor.data;
}

// The filters every list query shares. $2 from, $3 to, $4 customer, $5 product.
const ORDER_FILTERS = `
  o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)
  AND ($4::text IS NULL OR o.customer_id IN (
        SELECT cu4.customer_id FROM customers cu4
        WHERE cu4.org_id = $1 AND (lower(cu4.name) = lower($4) OR lower(cu4.email) = lower($4))))
  AND ($5::text IS NULL OR EXISTS (
        SELECT 1 FROM order_items oi5
        JOIN products p5 ON p5.org_id = oi5.org_id AND p5.product_id = oi5.product_id
        WHERE oi5.org_id = $1 AND oi5.order_id = o.order_id AND lower(p5.name) = lower($5)))`;

// One page. $6/$7 the cursor's (date, id) or NULL, $8 page size + 1 (the extra
// row only tells us whether another page exists).
const LIST_ORDERS_SQL = `
  SELECT o.order_id::text AS order_id, o.order_no, o.order_date::text AS order_date, cu.name AS customer,
         count(oi.line_no)::int AS lines,
         coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS total
  FROM orders o
  JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
  LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE ${ORDER_FILTERS}
    AND ($6::date IS NULL OR (o.order_date, o.order_id) < ($6::date, $7::bigint))
  GROUP BY o.order_id, o.order_no, o.order_date, cu.name
  ORDER BY o.order_date DESC, o.order_id DESC
  LIMIT $8`;

// The totals over every page, in one small row.
const MATCHING_SQL = `
  SELECT count(DISTINCT o.order_id)::int AS orders,
         coalesce(sum(oi.quantity * oi.unit_price), 0)::float8 AS revenue
  FROM orders o
  LEFT JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE ${ORDER_FILTERS}`;

const CUSTOMER_EXISTS_SQL = `
  SELECT 1 AS found FROM customers
  WHERE org_id = $1 AND (lower(name) = lower($2) OR lower(email) = lower($2)) LIMIT 1`;

const PRODUCT_EXISTS_SQL = `
  SELECT 1 AS found FROM products WHERE org_id = $1 AND lower(name) = lower($2) LIMIT 1`;

export async function listOrders(
  db: TenantDb,
  filters: OrderFilters,
  pageSize: number,
  cursorText?: string,
): Promise<OrderPage> {
  const cursor = cursorText ? decodeCursor(cursorText, filters) : null;

  // An unknown name would just give an empty page, which the model could
  // report as "no orders". Say what was wrong instead. Another company's
  // customer is "not found" too, word for word (book lesson 19.10).
  if (filters.customer && (await db.query(CUSTOMER_EXISTS_SQL, [db.orgId, filters.customer])).length === 0) {
    throw new RecoverableError(notFound("customer", filters.customer));
  }
  if (filters.product && (await db.query(PRODUCT_EXISTS_SQL, [db.orgId, filters.product])).length === 0) {
    throw new RecoverableError(notFound("product", filters.product));
  }

  const params = [db.orgId, filters.from ?? null, filters.to ?? null, filters.customer ?? null, filters.product ?? null];
  const rows = await db.query<OrderRow>(LIST_ORDERS_SQL, [...params, cursor?.d ?? null, cursor?.i ?? null, pageSize + 1]);
  const [matching] = await db.query<{ orders: number; revenue: number }>(MATCHING_SQL, params);

  const page = rows.slice(0, pageSize);
  const last = page.at(-1);
  const next_cursor =
    rows.length > pageSize && last
      ? encodeCursor({ v: 1, d: last.order_date, i: last.order_id, f: fingerprint(filters) })
      : null;
  return { orders: page, next_cursor, matching: matching ?? { orders: 0, revenue: 0 } };
}

/** The same words whether the row is missing or belongs to another company. */
export function notFound(kind: "customer" | "product", name: string): string {
  return (
    `No ${kind} named "${name}" was found in your company's sales data. ` +
    `Check the spelling, or ask the user which ${kind} they mean.`
  );
}

// ---------------------------------------------------------------------------
// create_order

export interface NewOrder {
  /** The customer's name or email. */
  customer: string;
  order_date: string;
  items: { product: string; quantity: number }[];
}

export interface CreatedOrder extends Record<string, unknown> {
  order_id: string;
  order_no: string;
  order_date: string;
  customer: string;
  lines: { line_no: number; product: string; quantity: number; unit_price: number; amount: number }[];
  total: number;
}

// One order number at a time per company: a transaction-level advisory lock
// on a number derived from the company. Two create_order calls for the same
// company take turns to read the highest number and insert the next one; two
// companies never wait for each other. Released at COMMIT or ROLLBACK, so it
// works through Hyperdrive and Neon's pooler.
const LOCK_ORDER_NUMBERS_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('order_no:' || $1, 0))`;

const FIND_CUSTOMER_SQL = `
  SELECT customer_id::text AS customer_id, name FROM customers
  WHERE org_id = $1 AND (lower(name) = lower($2) OR lower(email) = lower($2))
  ORDER BY customer_id LIMIT 2`;

const FIND_PRODUCTS_SQL = `
  SELECT product_id::text AS product_id, name FROM products
  WHERE org_id = $1 AND lower(name) = ANY($2::text[])`;

// The next SO-number in this company. Only well-formed numbers count, so a
// stray "SO-12a" can't break it; 1000 + 1 for a company with none yet.
const NEXT_ORDER_NO_SQL = `
  SELECT 'SO-' || (coalesce(max(substring(order_no FROM '^SO-([0-9]{1,9})$')::int), 1000) + 1) AS order_no
  FROM orders WHERE org_id = $1`;

const INSERT_ORDER_SQL = `
  INSERT INTO orders (org_id, order_no, customer_id, order_date)
  VALUES ($1, $2, $3, $4::date)
  RETURNING order_id::text AS order_id`;

// unit_price is copied from the product's CURRENT list price in the same
// statement, as designed in step 5: later price changes never rewrite this sale.
const INSERT_ITEMS_SQL = `
  INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
  SELECT $1, $2::bigint, v.line_no, p.product_id, v.quantity, p.list_price
  FROM unnest($3::bigint[], $4::int[]) WITH ORDINALITY AS v(product_id, quantity, line_no)
  JOIN products p ON p.org_id = $1 AND p.product_id = v.product_id
  RETURNING line_no::int AS line_no, product_id::text AS product_id, quantity, unit_price::float8 AS unit_price`;

/** Every query this file runs, for the query check in test/query-check.test.ts. */
export const ORDER_QUERIES = {
  LIST_ORDERS_SQL,
  MATCHING_SQL,
  CUSTOMER_EXISTS_SQL,
  PRODUCT_EXISTS_SQL,
  FIND_CUSTOMER_SQL,
  FIND_PRODUCTS_SQL,
  NEXT_ORDER_NO_SQL,
  INSERT_ORDER_SQL,
  INSERT_ITEMS_SQL,
};

export async function createOrder(db: TenantDb, order: NewOrder): Promise<CreatedOrder> {
  await db.query(LOCK_ORDER_NUMBERS_SQL, [db.orgId]);

  const customers = await db.query<{ customer_id: string; name: string }>(FIND_CUSTOMER_SQL, [db.orgId, order.customer]);
  const customer = customers[0];
  if (!customer) throw new RecoverableError(notFound("customer", order.customer));
  if (customers.length > 1) {
    throw new RecoverableError(
      `More than one customer is named "${order.customer}". Ask the user for the customer's email and pass that instead.`,
    );
  }

  const wanted = order.items.map((item) => item.product.toLowerCase());
  const products = await db.query<{ product_id: string; name: string }>(FIND_PRODUCTS_SQL, [db.orgId, wanted]);
  const byName = new Map(products.map((p) => [p.name.toLowerCase(), p]));
  const missing = order.items.find((item) => !byName.has(item.product.toLowerCase()));
  if (missing) throw new RecoverableError(notFound("product", missing.product));

  const [numbered] = await db.query<{ order_no: string }>(NEXT_ORDER_NO_SQL, [db.orgId]);
  const [inserted] = await db.query<{ order_id: string }>(INSERT_ORDER_SQL, [
    db.orgId,
    numbered!.order_no,
    customer.customer_id,
    order.order_date,
  ]);

  const productIds = order.items.map((item) => byName.get(item.product.toLowerCase())!.product_id);
  const lines = await db.query<{ line_no: number; product_id: string; quantity: number; unit_price: number }>(
    INSERT_ITEMS_SQL,
    [db.orgId, inserted!.order_id, productIds, order.items.map((item) => item.quantity)],
  );
  // Belt and braces: every line must have gone in, or the whole order rolls back.
  if (lines.length !== order.items.length) throw new Error("not every order line was inserted");

  const nameById = new Map(products.map((p) => [p.product_id, p.name]));
  const detailed = lines
    .sort((a, b) => a.line_no - b.line_no)
    .map((line) => ({
      line_no: line.line_no,
      product: nameById.get(line.product_id) ?? "",
      quantity: line.quantity,
      unit_price: line.unit_price,
      amount: Math.round(line.quantity * line.unit_price * 100) / 100,
    }));
  return {
    order_id: inserted!.order_id,
    order_no: numbered!.order_no,
    order_date: order.order_date,
    customer: customer.name,
    lines: detailed,
    total: Math.round(detailed.reduce((sum, line) => sum + line.amount, 0) * 100) / 100,
  };
}
