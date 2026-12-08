import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { type MigrationFile, runMigrations } from "../scripts/migration-runner";
import { withClient } from "../src/db/client";
import { createUser } from "./helpers";

// The migrations and the constraints, checked against this run's own real
// Postgres database (created and migrated by test/global-setup.ts).

const migrations = (env as unknown as { TEST_PG_MIGRATIONS: MigrationFile[] }).TEST_PG_MIGRATIONS;

/** Runs SQL as one company would, and returns the rows. */
async function sql<T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return withClient(async (client) => (await client.query<T>(text, params)).rows);
}

/** The Postgres error message a statement fails with, or null if it succeeds. */
async function failure(text: string, params: unknown[] = []): Promise<string | null> {
  try {
    await sql(text, params);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("the migration runner", () => {
  it("applies nothing the second time: every file is already recorded", async () => {
    const result = await withClient((client) => runMigrations(client, migrations));
    expect(result.applied).toEqual([]);
    expect(result.skipped).toEqual(migrations.map((m) => m.name).sort());
  });

  it("refuses to continue when an applied migration was edited", async () => {
    const edited = migrations.map((m, i) => (i === 0 ? { ...m, sql: `${m.sql}\n-- sneaky edit` } : m));
    await expect(withClient((client) => runMigrations(client, edited))).rejects.toThrow(/changed after it was applied/);
  });

  it("refuses a file name without a number in front", async () => {
    await expect(withClient((client) => runMigrations(client, [{ name: "add_stuff.sql", sql: "SELECT 1" }]))).rejects.toThrow(
      /0001_short_name\.sql/,
    );
  });
});

describe("the migrations moved every row of the demo spreadsheet", () => {
  it("255 spreadsheet rows become 279 order lines (12 rows held several products)", async () => {
    const [counts] = await sql<Record<string, number>>(`
      SELECT (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = 'demo-company') AS flat_rows,
             (SELECT count(*)::int FROM staging.flat_sales WHERE org_id = 'demo-company' AND product LIKE '%,%') AS list_rows,
             (SELECT count(*)::int FROM order_items WHERE org_id = 'demo-company') AS order_items,
             (SELECT count(*)::int FROM orders WHERE org_id = 'demo-company') AS orders,
             (SELECT count(*)::int FROM customers WHERE org_id = 'demo-company') AS customers,
             (SELECT sum(quantity * unit_price)::float8 FROM order_items WHERE org_id = 'demo-company') AS revenue`);
    expect(counts).toEqual({ flat_rows: 255, list_rows: 12, order_items: 279, orders: 140, customers: 8, revenue: 2415160 });
  });

  it("stores each customer once, with the city from their latest order", async () => {
    const rows = await sql(`SELECT name, city FROM customers WHERE org_id = 'demo-company' AND email = 'buying@lahoremart.pk'`);
    expect(rows).toEqual([{ name: "Lahore Mart", city: "Gujranwala" }]);
  });
});

describe("constraints: the database itself refuses bad rows", () => {
  it("won't let a row point at another company's row (org_id is in every foreign key)", async () => {
    const a = await createUser("Company A");
    const b = await createUser("Company B");
    const [customer] = await sql<{ customer_id: string }>(
      `INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'A customer', 'a@example.com', 'Karachi') RETURNING customer_id`,
      [a.orgId],
    );
    // Company B tries to record an order for company A's customer.
    const error = await failure(`INSERT INTO orders (org_id, order_no, customer_id, order_date) VALUES ($1, 'X-1', $2, '2026-01-01')`, [
      b.orgId,
      customer!.customer_id,
    ]);
    expect(error).toMatch(/violates foreign key constraint/);
  });

  it("refuses a quantity of zero and a negative price (CHECK)", async () => {
    expect(await failure(`INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price) VALUES ('x', 1, 1, 1, 0, 10)`)).toMatch(
      /check constraint/,
    );
    expect(await failure(`INSERT INTO products (org_id, category_id, name, list_price) VALUES ('x', 1, 'P', -1)`)).toMatch(
      /check constraint/,
    );
  });

  it("refuses the same email twice in one company, but allows it in another (UNIQUE per company)", async () => {
    const a = await createUser("Unique A");
    const b = await createUser("Unique B");
    const insert = `INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Same', 'same@example.com', 'Lahore')`;
    expect(await failure(insert, [a.orgId])).toBeNull();
    expect(await failure(insert, [a.orgId])).toMatch(/duplicate key value violates unique constraint/);
    expect(await failure(insert, [b.orgId])).toBeNull();
  });

  it("refuses a missing value (NOT NULL)", async () => {
    expect(await failure(`INSERT INTO customers (org_id, name, email) VALUES ('x', 'No city', 'n@example.com')`)).toMatch(
      /null value in column "city"/,
    );
  });
});
