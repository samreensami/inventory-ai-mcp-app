import { beforeAll, describe, expect, it } from "vitest";
import type { TenantDb } from "../src/db/tenant";
import { COMPARISONS, COMPARISON_NAMES, compareDesigns } from "../src/sales/compare";
import { ORDER_QUERIES, createOrder, listOrders } from "../src/sales/orders";
import { QUESTIONS, QUESTION_NAMES, answerQuestion } from "../src/sales/questions";
import { SCHEMA_QUERIES, describeSchema } from "../src/sales/schema-info";
import { STORE_QUERIES } from "../src/search/store";
import { POLICY_QUERIES } from "../src/search/policies";
import { PRODUCT_QUERIES } from "../src/search/products";
import { GROUP_BY, salesSummary } from "../src/sales/summary";
import { ORDER_FORM_QUERIES, orderChoices } from "../src/sales/order-form";
import { IMPORT_QUERIES } from "../src/imports/store";
import { REPORT_QUERIES } from "../src/reports/store";
import { EVENT_QUERIES } from "../src/events/outbox";
import { type TestUser, createUser } from "./helpers";
import { withoutRowLevelSecurity } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// The query check: catches the bug the data matrix CAN'T.
//
// A tool query that forgets `org_id = $1` still looks perfect in the matrix,
// because row-level security quietly hides the other companies' rows. The
// bug only shows the day the policies are off (a migration mistake, a role
// with BYPASSRLS, a copy of the data in another database). So we check the
// queries themselves, two ways:
//
//   1. Run every sales function with row-level security OFF (as the
//      superuser) for a company with no data, while other companies' data sit
//      in the same tables. Only each query's own company filter keeps them out.
//   2. Read every query text and require an `org_id = $1` filter in any query
//      that reads a company table.

let empty: TestUser; // a company with no sales at all
const OTHER_MARKERS = ["Alpha Traders", "Rice 5kg", "Lahore Mart", "F-1", "Grains"];

beforeAll(async () => {
  empty = await createUser("Query check company");
  // Someone else's data in the same tables (the demo company is there too).
  const other = await createUser("Query check neighbour");
  await seedFixture(other.orgId);
});

function expectNothingFromOthers(label: string, value: unknown): void {
  const text = JSON.stringify(value);
  for (const marker of OTHER_MARKERS) expect(text.includes(marker), `${label} returned "${marker}" with row-level security off`).toBe(false);
}

/** Every sales function, every variant, as one company. */
const CALLS: [label: string, run: (db: TenantDb) => Promise<unknown>][] = [
  ...QUESTION_NAMES.map((q): [string, (db: TenantDb) => Promise<unknown>] => [
    `answer_business_question ${q}`,
    (db) => answerQuestion(db, q, { limit: 50 }),
  ]),
  ["describe_schema", (db) => describeSchema(db, true)],
  ...COMPARISON_NAMES.map((c): [string, (db: TenantDb) => Promise<unknown>] => [`compare_designs ${c}`, (db) => compareDesigns(db, c)]),
  ["list_orders", (db) => listOrders(db, {}, 50)],
  ...GROUP_BY.map((g): [string, (db: TenantDb) => Promise<unknown>] => [`get_sales_summary ${g}`, (db) => salesSummary(db, g, { limit: 50 })]),
  // Step 9: the order form's customers and products.
  ["prepare_order", (db) => orderChoices(db)],
];

describe("query check 1: every tool's SQL, with row-level security off", () => {
  for (const [label, run] of CALLS) {
    it(`${label} filters by company itself`, async () => {
      let result: unknown;
      try {
        result = await withoutRowLevelSecurity(empty.orgId, run);
      } catch (error) {
        // A RecoverableError ("not found") is the right answer here.
        result = error instanceof Error ? error.message : error;
      }
      expectNothingFromOthers(label, result);
    });
  }
});

it("query check 1: create_order finds only the company's own customers, with row-level security off", async () => {
  // An empty company has no customers, so a correct create_order can only
  // say "not found", even though another company has an Alpha Traders.
  const attempt = withoutRowLevelSecurity(empty.orgId, (db) =>
    createOrder(db, { customer: "Alpha Traders", order_date: "2026-01-01", items: [{ product: "Rice 5kg", quantity: 1 }] }),
  );
  await expect(attempt).rejects.toThrow('No customer named "Alpha Traders"');
});

describe("query check 2: every query text that reads a company table has `org_id = $1`", () => {
  const COMPANY_TABLE = /\b(FROM|JOIN)\s+(staging\.)?(categories|customers|products|orders|order_items|flat_sales|policy_documents|policy_passages|imports|import_rows|report_runs|report_parts|reports|event_outbox|company_settings|company_event_settings)\b/i;
  const texts: [string, string][] = [
    ...Object.entries(QUESTIONS).map(([name, q]): [string, string] => [`QUESTIONS.${name}`, q.sql]),
    ...Object.entries(COMPARISONS).flatMap(([name, c]): [string, string][] => [
      [`COMPARISONS.${name}.flatSql`, c.flatSql],
      [`COMPARISONS.${name}.normalizedSql`, c.normalizedSql],
    ]),
    ...Object.entries(SCHEMA_QUERIES).map(([name, sql]): [string, string] => [name, sql]),
    ...Object.entries(ORDER_QUERIES).map(([name, sql]): [string, string] => [name, sql]),
    // Step 8: writing passages and product embeddings. Every one names the company, writes included.
    ...Object.entries(STORE_QUERIES).map(([name, sql]): [string, string] => [`STORE_QUERIES.${name}`, sql]),
    // Step 8: searching passages and products by meaning.
    ...Object.entries(POLICY_QUERIES).map(([name, sql]): [string, string] => [`POLICY_QUERIES.${name}`, sql]),
    ...Object.entries(PRODUCT_QUERIES).map(([name, sql]): [string, string] => [`PRODUCT_QUERIES.${name}`, sql]),
    // Step 12: the import tables.
    ...Object.entries(IMPORT_QUERIES).map(([name, sql]): [string, string] => [`IMPORT_QUERIES.${name}`, sql]),
    // Step 13: the report tables.
    ...Object.entries(REPORT_QUERIES).map(([name, sql]): [string, string] => [`REPORT_QUERIES.${name}`, sql]),
    // Step 15: the event outbox.
    ...Object.entries(EVENT_QUERIES).map(([name, sql]): [string, string] => [`EVENT_QUERIES.${name}`, sql]),
    // Step 9: the order form.
    ...Object.entries(ORDER_FORM_QUERIES).map(([name, sql]): [string, string] => [`ORDER_FORM_QUERIES.${name}`, sql]),
  ];

  it("every step-8 store query, writes included, names the company as $1", () => {
    for (const [name, sql] of Object.entries(STORE_QUERIES)) {
      expect(/\borg_id\s*=\s*\$1\b|VALUES \(\$1\b|SELECT \$1\b/.test(sql), name).toBe(true);
    }
  });

  it("finds the queries to check", () => {
    expect(texts.length).toBeGreaterThan(20);
  });

  for (const [name, sql] of texts) {
    it(name, () => {
      if (!COMPANY_TABLE.test(sql)) return; // catalog queries, the lock, plain INSERT ... VALUES
      expect(/\borg_id\s*=\s*\$1\b/.test(sql), `${name} reads a company table without "org_id = $1"`).toBe(true);
    });
  }
});
