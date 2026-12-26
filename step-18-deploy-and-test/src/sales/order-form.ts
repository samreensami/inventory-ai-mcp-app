import type { TenantDb } from "../db/tenant";

// prepare_order: what the order form offers to pick from, the company's own
// customers and products. Like every sales function it runs inside the
// caller's forTenant() transaction, and every query names the company as $1
// (row-level security would hide other companies anyway; the filter is the
// second lock, checked by test/query-check.test.ts).

/** The most of each the form lists: enough for a small distributor, small enough for the payload budget. */
export const MAX_CHOICES = 100;

const CUSTOMERS_SQL = `
  SELECT name, email FROM customers
  WHERE org_id = $1
  ORDER BY lower(name), customer_id
  LIMIT $2`;

const PRODUCTS_SQL = `
  SELECT name, list_price::float8 AS list_price FROM products
  WHERE org_id = $1
  ORDER BY lower(name), product_id
  LIMIT $2`;

/** Every query this file runs, for the query check in test/query-check.test.ts. */
export const ORDER_FORM_QUERIES = { CUSTOMERS_SQL, PRODUCTS_SQL };

export interface OrderChoices extends Record<string, unknown> {
  customers: { name: string; email: string }[];
  products: { name: string; list_price: number }[];
  /** True when the company has more than MAX_CHOICES of either. */
  truncated: { customers: boolean; products: boolean };
}

export async function orderChoices(db: TenantDb, limit = MAX_CHOICES): Promise<OrderChoices> {
  // One more than shown, to know whether the list was cut.
  const customers = await db.query<{ name: string; email: string }>(CUSTOMERS_SQL, [db.orgId, limit + 1]);
  const products = await db.query<{ name: string; list_price: number }>(PRODUCTS_SQL, [db.orgId, limit + 1]);
  return {
    customers: customers.slice(0, limit),
    products: products.slice(0, limit).map((p) => ({ name: p.name, list_price: Number(p.list_price) })),
    truncated: { customers: customers.length > limit, products: products.length > limit },
  };
}
