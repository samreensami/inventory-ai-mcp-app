import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import { type TestUser, callTool, createUser, tokenFor } from "./helpers";
import { ownerSql, withConnectorNoTenant } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// The data matrix (book lesson 19.12): act as company B against EVERY table
// and EVERY tool, and find nothing of company A's, while still finding B's own.
//
// Company A has the standard fixture (Alpha Traders, Rice 5kg, F-1 ...).
// Company B has its own, differently named data (Bravo Bazaar, Coffee 250g, B-1).
// So any of A's names in B's answers is a leak, and any missing B name is a
// broken query (for example one that ran outside forTenant and saw nothing).

let a: TestUser;
let b: TestUser;
let bToken: string;

/** Strings that only company A's data contains (and the demo company loaded by the migrations). */
let aMarkers: string[];
const B_MARKERS = ["Bravo Bazaar", "Coffee 250g", "B-1"];

const COMPANY_TABLES = [
  "categories",
  "customers",
  "products",
  "orders",
  "order_items",
  "staging.flat_sales",
  "staging.order_lines_1nf",
  "staging.orders_2nf",
  "staging.products_2nf",
  "staging.order_lines_2nf",
] as const;
/** The staging tables the connector has no right to read at all. */
const NOT_GRANTED = new Set(["staging.order_lines_1nf", "staging.orders_2nf", "staging.products_2nf", "staging.order_lines_2nf"]);

async function seedCompanyB(orgId: string): Promise<void> {
  for (const sql of [
    `INSERT INTO categories (org_id, name) VALUES ($1, 'Coffee')`,
    `INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Bravo Bazaar', 'bravo@example.com', 'Multan')`,
    `INSERT INTO products (org_id, category_id, name, list_price)
     SELECT $1, category_id, 'Coffee 250g', 900 FROM categories WHERE org_id = $1`,
    `INSERT INTO orders (org_id, order_no, customer_id, order_date)
     SELECT $1, 'B-1', customer_id, '2026-03-15' FROM customers WHERE org_id = $1`,
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, o.order_id, 1, p.product_id, 3, 900 FROM orders o JOIN products p ON p.org_id = o.org_id WHERE o.org_id = $1`,
    `INSERT INTO staging.flat_sales (org_id, line_no, order_no, order_date, customer_name, customer_email,
       customer_city, product, category, quantity, unit_price)
     VALUES ($1, 1, 'B-1', '2026-03-15', 'Bravo Bazaar', 'bravo@example.com', 'Multan', 'Coffee 250g', 'Coffee', '3', '900.00')`,
  ]) {
    await ownerSql(sql, [orgId]);
  }
}

beforeAll(async () => {
  a = await createUser("Matrix company A");
  b = await createUser("Matrix company B");
  await seedFixture(a.orgId);
  await seedCompanyB(b.orgId);
  bToken = await tokenFor(b);
  aMarkers = ["Alpha Traders", "Beta Stores", "Gamma Mart", "Rice 5kg", "Tea 1kg", "Flour 10kg", "alpha@example.com", "F-1", "F-3", "Lahore Mart", a.orgId];
});

function expectNoLeak(label: string, value: unknown): void {
  const text = JSON.stringify(value);
  for (const marker of aMarkers) expect(text.includes(marker), `${label} leaked "${marker}"`).toBe(false);
}

function expectOwnData(label: string, value: unknown, marker = "Bravo Bazaar"): void {
  expect(JSON.stringify(value).includes(marker), `${label} is missing company B's own "${marker}"`).toBe(true);
}

describe("data matrix: every table, as company B inside forTenant", () => {
  for (const table of COMPANY_TABLES) {
    it(`${table}: sees only B's rows, or isn't readable at all`, async () => {
      const read = forTenant(b, (db) =>
        db.query<{ others: number; own: number }>(
          `SELECT count(*) FILTER (WHERE org_id <> $1)::int AS others, count(*) FILTER (WHERE org_id = $1)::int AS own FROM ${table}`,
          [db.orgId],
        ),
      );
      if (NOT_GRANTED.has(table)) {
        await expect(read).rejects.toThrow();
        return;
      }
      const [counts] = await read;
      expect(counts?.others, `${table} shows other companies' rows`).toBe(0);
      expect(counts?.own, `${table} hides B's own rows`).toBeGreaterThan(0);
    });
  }
});

describe("data matrix: every table with NO company set (a query outside forTenant)", () => {
  for (const table of COMPANY_TABLES.filter((t) => !NOT_GRANTED.has(t))) {
    it(`${table}: sees nothing at all (fails closed)`, async () => {
      const [row] = await withConnectorNoTenant(async (client) => (await client.query(`SELECT count(*)::int AS n FROM ${table}`)).rows);
      expect(row.n).toBe(0);
    });
  }
});

describe("data matrix: writes as company B", () => {
  it("can't insert an order or an order line for company A (WITH CHECK)", async () => {
    const [aOrder] = await ownerSql<{ order_id: string; customer_id: string; product_id: string }>(
      `SELECT o.order_id::text, o.customer_id::text, oi.product_id::text
       FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1 LIMIT 1`,
      [a.orgId],
    );
    await expect(
      forTenant(b, (db) =>
        db.query(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'LEAK-1', $2, '2026-01-01')`, [
          a.orgId,
          aOrder!.customer_id,
        ]),
      ),
    ).rejects.toThrow();
    await expect(
      forTenant(b, (db) =>
        db.query(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ($1, $2, 99, $3, 1, 1)`, [
          a.orgId,
          aOrder!.order_id,
          aOrder!.product_id,
        ]),
      ),
    ).rejects.toThrow();
    expect(await ownerSql(`SELECT 1 FROM orders WHERE order_no = 'LEAK-1' UNION ALL SELECT 1 FROM order_items WHERE line_no = 99`)).toEqual([]);
  });

  it("can't change or delete anyone's rows, or create customers and products (no such rights)", async () => {
    for (const sql of [
      `UPDATE orders SET order_date = '2000-01-01'`,
      `DELETE FROM order_items`,
      `TRUNCATE orders CASCADE`,
      `INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'X', 'x@example.com', 'X')`,
    ]) {
      await expect(forTenant(b, (db) => db.query(sql, sql.includes("$1") ? [db.orgId] : [])), sql).rejects.toThrow();
    }
  });
});

describe("data matrix: every tool, as company B", () => {
  const QUESTIONS = [
    "monthly_revenue",
    "top_products",
    "top_customers",
    "revenue_by_category",
    "revenue_by_city",
    "average_order_value",
    "customer_order_frequency",
    "inactive_customers",
    "price_changes",
    "slow_moving_products",
  ];

  for (const question of QUESTIONS) {
    it(`answer_business_question ${question}`, async () => {
      const body = await callTool(bToken, "answer_business_question", { question, limit: 50 });
      expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
      expectNoLeak(question, body);
    });
  }

  it("answer_business_question returns B's own data", async () => {
    expectOwnData("top_customers", await callTool(bToken, "answer_business_question", { question: "top_customers" }));
    expectOwnData("top_products", await callTool(bToken, "answer_business_question", { question: "top_products" }), "Coffee 250g");
  });

  it("describe_schema counts only B's rows", async () => {
    const body = await callTool(bToken, "describe_schema", { include_staging: true });
    expectNoLeak("describe_schema", body);
    const tables = (body.result?.structuredContent as { tables: { table: string; rowsForYourCompany: number }[] }).tables;
    expect(Object.fromEntries(tables.map((t) => [t.table, t.rowsForYourCompany]))).toEqual({
      categories: 1,
      customers: 1,
      products: 1,
      orders: 1,
      order_items: 1,
      "staging.flat_sales": 1,
    });
  });

  for (const comparison of ["customer_count", "customer_cities", "revenue_by_customer"]) {
    it(`compare_designs ${comparison}`, async () => {
      const body = await callTool(bToken, "compare_designs", { comparison });
      expect(body.result?.isError).toBeFalsy();
      expectNoLeak(comparison, body);
    });
  }

  it("list_orders shows only B-1", async () => {
    const body = await callTool(bToken, "list_orders", { page_size: 50 });
    expectNoLeak("list_orders", body);
    expect((body.result?.structuredContent as { orders: { order_no: string }[] }).orders.map((o) => o.order_no)).toEqual(["B-1"]);
  });

  for (const group_by of ["month", "product", "customer"]) {
    it(`get_sales_summary by ${group_by}`, async () => {
      const body = await callTool(bToken, "get_sales_summary", { group_by, limit: 50 });
      expectNoLeak(group_by, body);
      expect(body.result?.structuredContent).toMatchObject({ totals: { orders: 1, revenue: 2700 } });
    });
  }

  it("filters and create_order say 'not found' for A's customer exactly as for one that doesn't exist", async () => {
    const forA = await callTool(bToken, "list_orders", { customer: "Alpha Traders" });
    const forNobody = await callTool(bToken, "list_orders", { customer: "Nobody Ltd" });
    expect(forA.result?.content?.[0]?.text?.replace("Alpha Traders", "X")).toBe(forNobody.result?.content?.[0]?.text?.replace("Nobody Ltd", "X"));

    const createA = await callTool(bToken, "create_order", { customer: "Alpha Traders", items: [{ product: "Coffee 250g", quantity: 1 }] });
    const createNobody = await callTool(bToken, "create_order", { customer: "Nobody Ltd", items: [{ product: "Coffee 250g", quantity: 1 }] });
    expect(createA.result?.isError).toBe(true);
    expect(createA.result?.content?.[0]?.text?.replace("Alpha Traders", "X")).toBe(createNobody.result?.content?.[0]?.text?.replace("Nobody Ltd", "X"));

    // And A's product, on B's own customer.
    const productA = await callTool(bToken, "create_order", { customer: "Bravo Bazaar", items: [{ product: "Rice 5kg", quantity: 1 }] });
    expect(productA.result?.content?.[0]?.text).toContain('No product named "Rice 5kg"');
  });

  it("create_order writes only to B", async () => {
    const body = await callTool(bToken, "create_order", { customer: "Bravo Bazaar", items: [{ product: "Coffee 250g", quantity: 2 }] });
    expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
    expectNoLeak("create_order", body);
    const orderNo = (body.result?.structuredContent as { order_no: string }).order_no;
    const owners = await ownerSql<{ org_id: string }>(`SELECT DISTINCT org_id FROM orders WHERE order_no = $1 AND org_id IN ($2, $3)`, [orderNo, a.orgId, b.orgId]);
    expect(owners).toEqual([{ org_id: b.orgId }]);
  });
});
