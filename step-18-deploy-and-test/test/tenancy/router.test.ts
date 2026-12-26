import { beforeAll, describe, expect, it } from "vitest";
import { hyperdriveFor } from "../../src/db/client";
import { DatabaseUnavailableError, findPlacement, forTenant } from "../../src/db/tenant";
import { type TestUser, callTool, createUser, postTool, tokenFor } from "../helpers";
import { ownerSql } from "../owner-db";
import { seedFixture } from "../sales-fixture";

// The tenant router (TENANCY.md section 5). Two companies:
//   A          shared tier: the shared database, with row-level security
//   Northwind  enterprise tier: its OWN database (this run's second test
//              database, standing in for its own Neon project) through
//              the HYPERDRIVE_TENANT_NORTHWIND binding
// The same tools, the same SQL. Neither company may ever see the other's
// data, and Northwind's data must never land in the shared database.

const NORTHWIND = "HYPERDRIVE_TENANT_NORTHWIND";
const A_MARKERS = ["Alpha Traders", "Rice 5kg", "F-1"];
const N_MARKERS = ["Northwind Customer", "Kettle 2L", "N-1"];

let a: TestUser;
let northwind: TestUser;

/** Northwind's own sample data, in ITS database, with names A's data never uses. */
async function seedNorthwind(orgId: string): Promise<void> {
  for (const sql of [
    `INSERT INTO categories (org_id, name) VALUES ($1, 'Kitchen')`,
    `INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Northwind Customer', 'buyer@northwind.example', 'Karachi')`,
    `INSERT INTO products (org_id, category_id, name, list_price) SELECT $1, category_id, 'Kettle 2L', 4500 FROM categories WHERE org_id = $1`,
    `INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, 'N-1', customer_id, '2026-05-01' FROM customers WHERE org_id = $1`,
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
     SELECT $1, o.order_id, 1, p.product_id, 2, 4500 FROM orders o JOIN products p ON p.org_id = o.org_id WHERE o.org_id = $1`,
  ]) {
    await ownerSql(sql, [orgId], "northwind");
  }
}

/** What `npm run tenant:register -- --tier enterprise` does: the owner moves a company to its own database. */
async function makeEnterprise(orgId: string, binding = NORTHWIND): Promise<void> {
  await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [orgId, binding]);
}

function expectNone(label: string, value: unknown, markers: string[]): void {
  const text = JSON.stringify(value);
  for (const marker of markers) expect(text.includes(marker), `${label} leaked "${marker}"`).toBe(false);
}

beforeAll(async () => {
  a = await createUser("Shared company A");
  await seedFixture(a.orgId);
  northwind = await createUser("Northwind Retail");
  await makeEnterprise(northwind.orgId);
  northwind = { ...northwind, databaseBinding: NORTHWIND };
  await seedNorthwind(northwind.orgId);
});

describe("placement: where each company's data lives", () => {
  it("puts every new company on the shared tier (the afterCreateOrganization hook)", async () => {
    const fresh = await createUser("Brand new");
    expect(await ownerSql(`SELECT tier, database_binding FROM tenants WHERE org_id = $1`, [fresh.orgId])).toEqual([
      { tier: "shared", database_binding: "HYPERDRIVE" },
    ]);
  });

  it("finds each company's own placement", async () => {
    expect(await findPlacement(a.orgId)).toEqual({ tier: "shared", databaseBinding: "HYPERDRIVE" });
    expect(await findPlacement(northwind.orgId)).toEqual({ tier: "enterprise", databaseBinding: NORTHWIND });
  });

  it("refuses (503) a company with no placement, and never guesses the shared database", async () => {
    const lost = await createUser("No placement");
    await ownerSql(`DELETE FROM tenants WHERE org_id = $1`, [lost.orgId]);
    expect(await findPlacement(lost.orgId)).toBeNull();
    const response = await postTool(await tokenFor(lost), "list_orders", {});
    expect(response.status).toBe(503);
    expect(await response.text()).toContain("isn't set up");
  });

  it("refuses (503) a company whose placement names a binding this Worker doesn't have", async () => {
    const ghost = await createUser("Ghost database");
    await makeEnterprise(ghost.orgId, "HYPERDRIVE_TENANT_GHOST");
    expect(await findPlacement(ghost.orgId)).toBeNull();
    expect((await postTool(await tokenFor(ghost), "list_orders", {})).status).toBe(503);
  });

  it("the table itself refuses a binding of the wrong shape, or a tier that doesn't match it", async () => {
    await expect(ownerSql(`UPDATE tenants SET database_binding = 'DB_X' WHERE org_id = $1`, [a.orgId])).rejects.toThrow();
    await expect(ownerSql(`UPDATE tenants SET tier = 'enterprise' WHERE org_id = $1`, [a.orgId])).rejects.toThrow();
    await expect(ownerSql(`UPDATE tenants SET database_binding = $2 WHERE org_id = $1`, [a.orgId, NORTHWIND])).rejects.toThrow();
  });
});

describe("the connector can't change where a company's data lives", () => {
  it("can't add an enterprise row, even for its own company", async () => {
    const orgId = `rogue-${Date.now()}`;
    await expect(
      forTenant({ orgId, databaseBinding: "HYPERDRIVE" }, (db) =>
        db.query(`INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'enterprise', $2)`, [db.orgId, NORTHWIND]),
      ),
    ).rejects.toThrow(DatabaseUnavailableError);
    expect(await ownerSql(`SELECT 1 FROM tenants WHERE org_id = $1`, [orgId])).toEqual([]);
  });

  it("can't move its own company, or delete its row", async () => {
    await expect(
      forTenant(a, (db) => db.query(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [db.orgId, NORTHWIND])),
    ).rejects.toThrow(DatabaseUnavailableError);
    await expect(forTenant(a, (db) => db.query(`DELETE FROM tenants WHERE org_id = $1`, [db.orgId]))).rejects.toThrow(DatabaseUnavailableError);
    expect(await findPlacement(a.orgId)).toEqual({ tier: "shared", databaseBinding: "HYPERDRIVE" });
  });

  it("sees only its own company's row", async () => {
    const rows = await forTenant(a, (db) => db.query<{ org_id: string }>(`SELECT org_id FROM tenants`));
    expect(rows).toEqual([{ org_id: a.orgId }]);
  });

  it("has only SELECT on the table, and INSERT on org_id alone", async () => {
    const [can] = await ownerSql(
      `SELECT has_table_privilege('stockroom_connector', 'tenants', 'INSERT') AS insert_any,
              has_column_privilege('stockroom_connector', 'tenants', 'org_id', 'INSERT') AS insert_org,
              has_column_privilege('stockroom_connector', 'tenants', 'tier', 'INSERT') AS insert_tier,
              has_column_privilege('stockroom_connector', 'tenants', 'database_binding', 'INSERT') AS insert_binding,
              has_table_privilege('stockroom_connector', 'tenants', 'UPDATE') AS update,
              has_table_privilege('stockroom_connector', 'tenants', 'DELETE') AS delete`,
    );
    expect(can).toEqual({ insert_any: false, insert_org: true, insert_tier: false, insert_binding: false, update: false, delete: false });
  });
});

describe("the same tools reach the right database, and tools can't tell which", () => {
  it("Northwind sees its own orders, from its own database", async () => {
    const body = await callTool(await tokenFor(northwind), "list_orders", { page_size: 50 });
    expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
    expect((body.result?.structuredContent as { orders: { order_no: string }[] }).orders.map((o) => o.order_no)).toEqual(["N-1"]);
    expectNone("Northwind list_orders", body, A_MARKERS);
  });

  it("company A sees only its own orders, and nothing of Northwind's", async () => {
    const body = await callTool(await tokenFor(a), "list_orders", { page_size: 50 });
    expect(body.result?.isError).toBeFalsy();
    expectNone("A list_orders", body, N_MARKERS);
    expect(JSON.stringify(body)).toContain("F-1");
  });

  for (const [tool, args] of [
    ["get_sales_summary", { group_by: "customer" }],
    ["answer_business_question", { question: "top_products" }],
    ["describe_schema", {}],
  ] as const) {
    it(`${tool}: each company gets only its own answer`, async () => {
      const forN = await callTool(await tokenFor(northwind), tool, args);
      const forA = await callTool(await tokenFor(a), tool, args);
      expect(forN.result?.isError, JSON.stringify(forN).slice(0, 300)).toBeFalsy();
      expectNone(`Northwind ${tool}`, forN, A_MARKERS);
      expectNone(`A ${tool}`, forA, N_MARKERS);
    });
  }

  it("Northwind's data is only in its own database: the shared one holds nothing of it", async () => {
    const tables = ["categories", "customers", "products", "orders", "order_items", "staging.flat_sales"];
    for (const table of tables) {
      expect(await ownerSql(`SELECT 1 FROM ${table} WHERE org_id = $1`, [northwind.orgId]), table).toEqual([]);
    }
    expect(await ownerSql(`SELECT order_no FROM orders WHERE org_id = $1`, [northwind.orgId], "northwind")).toEqual([{ order_no: "N-1" }]);
  });

  it("create_order for Northwind writes to its own database only", async () => {
    const body = await callTool(await tokenFor(northwind), "create_order", {
      customer: "Northwind Customer",
      items: [{ product: "Kettle 2L", quantity: 1 }],
    });
    expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
    const orderNo = (body.result?.structuredContent as { order_no: string }).order_no;
    expect(await ownerSql(`SELECT 1 FROM orders WHERE order_no = $1 AND org_id = $2`, [orderNo, northwind.orgId], "northwind")).toHaveLength(1);
    expect(await ownerSql(`SELECT 1 FROM orders WHERE org_id = $1`, [northwind.orgId])).toEqual([]);
  });

  it("A's customer is 'not found' for Northwind, exactly like one that doesn't exist", async () => {
    const token = await tokenFor(northwind);
    const forA = await callTool(token, "create_order", { customer: "Alpha Traders", items: [{ product: "Kettle 2L", quantity: 1 }] });
    const forNobody = await callTool(token, "create_order", { customer: "Nobody Ltd", items: [{ product: "Kettle 2L", quantity: 1 }] });
    expect(forA.result?.isError).toBe(true);
    expect(forA.result?.content?.[0]?.text?.replace("Alpha Traders", "X")).toBe(forNobody.result?.content?.[0]?.text?.replace("Nobody Ltd", "X"));
  });
});

describe("the router's own guards", () => {
  it("refuses a binding name of the wrong shape, or one this Worker doesn't have", () => {
    expect(() => hyperdriveFor("HYPERDRIVE; DROP TABLE orders")).toThrow();
    expect(() => hyperdriveFor("AUTH_DB")).toThrow();
    expect(() => hyperdriveFor("HYPERDRIVE_TENANT_GHOST")).toThrow();
    expect(hyperdriveFor(NORTHWIND).connectionString).toBeTruthy();
  });

  it("stops any statement that runs longer than 5 seconds (noisy neighbours)", async () => {
    const started = Date.now();
    await expect(forTenant(a, (db) => db.query(`SELECT pg_sleep(7)`))).rejects.toThrow(DatabaseUnavailableError);
    expect(Date.now() - started).toBeLessThan(6_500);
  }, 15_000);

  it("both databases have exactly the same migrations applied", async () => {
    const names = `SELECT name FROM schema_migrations ORDER BY name`;
    const shared = await ownerSql<{ name: string }>(names);
    expect(shared.map((m) => m.name)).toContain("0007_tenants.sql");
    expect(await ownerSql<{ name: string }>(names, [], "northwind")).toEqual(shared);
  });
});
