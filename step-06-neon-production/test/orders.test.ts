import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import { createOrder } from "../src/sales/orders";
import { type TestUser, callTool, createUser, postMcp, tokenFor } from "./helpers";
import { ownerSql } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// list_orders, get_sales_summary and create_order, through /mcp with real
// tokens, as the connector role under row-level security.
// The fixture's orders (see test/sales-fixture.ts), newest first:
//   F-3 2026-04-02 Alpha 460 · F-2 2026-03-20 Beta 100 · F-1 2026-03-05 Alpha 250 · F-4 2026-01-10 Gamma 200

type Order = { order_no: string; order_date: string; customer: string; lines: number; total: number };
type Page = { orders: Order[]; next_cursor: string | null; matching: { orders: number; revenue: number } };

let reader: TestUser; // a company with the fixture, used read-only
let readerToken: string;

beforeAll(async () => {
  reader = await createUser("Orders reader");
  await seedFixture(reader.orgId);
  readerToken = await tokenFor(reader);
});

async function page(token: string, args: Record<string, unknown> = {}): Promise<Page> {
  const body = await callTool(token, "list_orders", args);
  expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
  return body.result?.structuredContent as Page;
}

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const first = await page(readerToken, { page_size: 3 });
    expect(first.orders.map((o) => o.order_no)).toEqual(["F-3", "F-2", "F-1"]);
    expect(first.matching).toEqual({ orders: 4, revenue: 1010 });
    expect(first.next_cursor).toBeTruthy();

    const second = await page(readerToken, { page_size: 3, cursor: first.next_cursor });
    expect(second.orders.map((o) => o.order_no)).toEqual(["F-4"]);
    expect(second.next_cursor).toBeNull();
    expect(second.orders[0]).toMatchObject({ order_date: "2026-01-10", customer: "Gamma Mart", lines: 1, total: 200 });
  });

  it("filters by date range, customer (name or email) and product", async () => {
    expect((await page(readerToken, { from: "2026-03-01", to: "2026-03-31" })).orders.map((o) => o.order_no)).toEqual(["F-2", "F-1"]);
    expect((await page(readerToken, { customer: "alpha traders" })).orders.map((o) => o.order_no)).toEqual(["F-3", "F-1"]);
    expect((await page(readerToken, { customer: "beta@example.com" })).matching).toEqual({ orders: 1, revenue: 100 });
    // Orders that INCLUDE tea, with their whole totals.
    expect((await page(readerToken, { product: "Tea 1kg" })).orders.map((o) => o.order_no)).toEqual(["F-3", "F-1", "F-4"]);
  });

  it("names an unknown customer or product instead of returning an empty page", async () => {
    const body = await callTool(readerToken, "list_orders", { customer: "Nobody Ltd" });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain('No customer named "Nobody Ltd"');
  });

  it("refuses a cursor that was tampered with or used with other filters", async () => {
    const first = await page(readerToken, { page_size: 1 });
    const tampered = await callTool(readerToken, "list_orders", { cursor: "bm90LWEtY3Vyc29y" });
    expect(tampered.result?.content?.[0]?.text).toContain("isn't valid");
    const otherFilters = await callTool(readerToken, "list_orders", { page_size: 1, cursor: first.next_cursor, customer: "Gamma Mart" });
    expect(otherFilters.result?.content?.[0]?.text).toContain("different filters");
  });

  it("refuses a page size over 50", async () => {
    const response = await postMcp(readerToken, "tools/call", { name: "list_orders", arguments: { page_size: 5000 } }, "list_orders");
    const body = (await response.json()) as { error?: unknown; result?: { isError?: boolean } };
    expect(body.error !== undefined || body.result?.isError === true).toBe(true);
  });
});

describe("get_sales_summary", () => {
  it("gives totals and the top groups, and says when the list was cut", async () => {
    const body = await callTool(readerToken, "get_sales_summary", { group_by: "customer", limit: 2 });
    expect(body.result?.structuredContent).toMatchObject({
      totals: { orders: 4, revenue: 1010, average_order_value: 252.5 },
      rows: [
        { customer: "Alpha Traders", revenue: 710 },
        { customer: "Gamma Mart", revenue: 200 },
      ],
      truncated: true,
    });
  });

  it("groups by month within a period", async () => {
    const body = await callTool(readerToken, "get_sales_summary", { group_by: "month", from: "2026-03-01", to: "2026-04-30" });
    expect(body.result?.structuredContent).toMatchObject({
      totals: { orders: 3, revenue: 810 },
      rows: [
        { month: "2026-03", orders: 2, revenue: 350 },
        { month: "2026-04", orders: 1, revenue: 460 },
      ],
      truncated: false,
    });
  });
});

describe("create_order", () => {
  let writer: TestUser;
  let writerToken: string;

  beforeAll(async () => {
    writer = await createUser("Order writer");
    await seedFixture(writer.orgId);
    writerToken = await tokenFor(writer);
  });

  it("creates the order and its lines, priced at today's list price, with the next order number", async () => {
    const body = await callTool(writerToken, "create_order", {
      customer: "Beta Stores",
      order_date: "2026-05-01",
      items: [
        { product: "rice 5kg", quantity: 2 },
        { product: "Flour 10kg", quantity: 1 },
      ],
    });
    expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
    expect(body.result?.structuredContent).toMatchObject({
      order_no: "SO-1001",
      customer: "Beta Stores",
      order_date: "2026-05-01",
      // Rice sold at 100 before April; its list price is 120 now.
      lines: [
        { line_no: 1, product: "Rice 5kg", quantity: 2, unit_price: 120, amount: 240 },
        { line_no: 2, product: "Flour 10kg", quantity: 1, unit_price: 80, amount: 80 },
      ],
      total: 320,
    });
    const [saved] = await ownerSql<{ lines: number; total: number }>(
      `SELECT count(*)::int AS lines, sum(oi.quantity * oi.unit_price)::float8 AS total
       FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       WHERE o.org_id = $1 AND o.order_no = 'SO-1001'`,
      [writer.orgId],
    );
    expect(saved).toEqual({ lines: 2, total: 320 });
  });

  it("gives every order its own number when several arrive at once", async () => {
    const calls = Array.from({ length: 5 }, () =>
      callTool(writerToken, "create_order", { customer: "gamma@example.com", order_date: "2026-05-02", items: [{ product: "Tea 1kg", quantity: 1 }] }),
    );
    const numbers = (await Promise.all(calls)).map((b) => (b.result?.structuredContent as { order_no: string }).order_no);
    expect(new Set(numbers).size).toBe(5);
  });

  it("saves nothing when a product doesn't exist", async () => {
    const before = await ownerSql<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [writer.orgId]);
    const body = await callTool(writerToken, "create_order", {
      customer: "Beta Stores",
      items: [
        { product: "Rice 5kg", quantity: 1 },
        { product: "Caviar", quantity: 1 },
      ],
    });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain('Nothing was saved. No product named "Caviar"');
    expect(await ownerSql(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [writer.orgId])).toEqual(before);
  });

  it("rolls back the order header when anything fails after it was inserted (one transaction)", async () => {
    const before = await ownerSql<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [writer.orgId]);
    await expect(
      forTenant(writer, async (db) => {
        await createOrder(db, { customer: "Beta Stores", order_date: "2026-05-03", items: [{ product: "Tea 1kg", quantity: 1 }] });
        throw new Error("the lines failed");
      }),
    ).rejects.toThrow();
    expect(await ownerSql(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [writer.orgId])).toEqual(before);
  });

  it("refuses a future date, a repeated product and a zero quantity", async () => {
    const future = await callTool(writerToken, "create_order", { customer: "Beta Stores", order_date: "2999-01-01", items: [{ product: "Tea 1kg", quantity: 1 }] });
    expect(future.result?.content?.[0]?.text).toContain("in the future");

    for (const items of [
      [
        { product: "Tea 1kg", quantity: 1 },
        { product: "tea 1KG", quantity: 2 },
      ],
      [{ product: "Tea 1kg", quantity: 0 }],
    ]) {
      const response = await postMcp(writerToken, "tools/call", { name: "create_order", arguments: { customer: "Beta Stores", items } }, "create_order");
      const body = (await response.json()) as { error?: unknown; result?: { isError?: boolean } };
      expect(body.error !== undefined || body.result?.isError === true).toBe(true);
    }
  });

  it("needs the sales:write scope", async () => {
    const readOnly = await tokenFor(writer, { scopes: ["sales:read"] });
    const body = await callTool(readOnly, "create_order", { customer: "Beta Stores", items: [{ product: "Tea 1kg", quantity: 1 }] });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain('"sales:write"');
  });
});
