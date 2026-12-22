import { beforeAll, describe, expect, it } from "vitest";
import { type TestUser, addMember, callTool, createUser, postMcp, tokenFor } from "./helpers";
import { FIXTURE, seedFixture } from "./sales-fixture";

// Every test here runs real SQL against this run's own Postgres database
// (see test/global-setup.ts), through /mcp, with a real signed token.

type Row = Record<string, string | number | null>;

let owner: TestUser; // the company with the fixture data
let ownerToken: string;
let outsider: TestUser; // another company, with no data at all
let outsiderToken: string;

beforeAll(async () => {
  owner = await createUser("Fixture owner");
  outsider = await createUser("Outsider");
  await seedFixture(owner.orgId);
  ownerToken = await tokenFor(owner);
  outsiderToken = await tokenFor(outsider);
});

async function ask(token: string, question: string, args: Record<string, unknown> = {}): Promise<Row[]> {
  const body = await callTool(token, "answer_business_question", { question, ...args });
  expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
  return body.result?.structuredContent?.rows as Row[];
}

describe("answer_business_question: each answer matches the numbers worked out by hand", () => {
  it("monthly_revenue", async () => {
    expect(await ask(ownerToken, "monthly_revenue")).toEqual([
      { month: "2026-01", orders: 1, revenue: 200 },
      { month: "2026-03", orders: 2, revenue: 350 },
      { month: "2026-04", orders: 1, revenue: 460 },
    ]);
  });

  it("top_products ranks by revenue and leaves out what never sold", async () => {
    expect(await ask(ownerToken, "top_products")).toEqual([
      { product: "Rice 5kg", category: "Grains", units: 6, revenue: 660 },
      { product: "Tea 1kg", category: "Tea", units: 7, revenue: 350 },
    ]);
  });

  it("top_customers, and the same question for March only", async () => {
    expect(await ask(ownerToken, "top_customers")).toEqual([
      { customer: "Alpha Traders", city: "Hyderabad", orders: 2, revenue: 710 },
      { customer: "Gamma Mart", city: "Quetta", orders: 1, revenue: 200 },
      { customer: "Beta Stores", city: "Lahore", orders: 1, revenue: 100 },
    ]);
    expect(await ask(ownerToken, "top_customers", { from: "2026-03-01", to: "2026-03-31", limit: 1 })).toEqual([
      { customer: "Alpha Traders", city: "Hyderabad", orders: 1, revenue: 250 },
    ]);
  });

  it("revenue_by_category and revenue_by_city", async () => {
    expect(await ask(ownerToken, "revenue_by_category")).toEqual([
      { category: "Grains", units: 6, revenue: 660 },
      { category: "Tea", units: 7, revenue: 350 },
    ]);
    expect(await ask(ownerToken, "revenue_by_city")).toEqual([
      { city: "Hyderabad", customers: 1, revenue: 710 },
      { city: "Quetta", customers: 1, revenue: 200 },
      { city: "Lahore", customers: 1, revenue: 100 },
    ]);
  });

  it("average_order_value", async () => {
    expect(await ask(ownerToken, "average_order_value")).toEqual([
      { orders: FIXTURE.orders, revenue: FIXTURE.totalRevenue, average_order_value: 252.5 },
    ]);
  });

  it("customer_order_frequency", async () => {
    expect(await ask(ownerToken, "customer_order_frequency")).toEqual([
      { customer: "Alpha Traders", orders: 2, first_order: "2026-03-05", last_order: "2026-04-02" },
      { customer: "Beta Stores", orders: 1, first_order: "2026-03-20", last_order: "2026-03-20" },
      { customer: "Gamma Mart", orders: 1, first_order: "2026-01-10", last_order: "2026-01-10" },
    ]);
  });

  it("inactive_customers finds who did not order in March and April", async () => {
    expect(await ask(ownerToken, "inactive_customers", { from: "2026-03-01", to: "2026-04-30" })).toEqual([
      { customer: "Gamma Mart", city: "Quetta", last_order: "2026-01-10" },
    ]);
  });

  it("price_changes shows the price each line was SOLD at, kept on purpose", async () => {
    expect(await ask(ownerToken, "price_changes")).toEqual([
      { product: "Rice 5kg", list_price: 120, lowest_sold: 100, highest_sold: 120, list_price_since: "2026-04-02" },
    ]);
  });

  it("slow_moving_products includes a product that never sold", async () => {
    expect(await ask(ownerToken, "slow_moving_products")).toEqual([
      { product: "Flour 10kg", category: "Grains", units: 0, revenue: 0 },
      { product: "Rice 5kg", category: "Grains", units: 6, revenue: 660 },
      { product: "Tea 1kg", category: "Tea", units: 7, revenue: 350 },
    ]);
  });
});

describe("answer_business_question: inputs it refuses", () => {
  it("rejects a question that is not on the list (no free-form SQL)", async () => {
    const response = await postMcp(
      ownerToken,
      "tools/call",
      { name: "answer_business_question", arguments: { question: "SELECT * FROM customers" } },
      "answer_business_question",
    );
    const body = (await response.json()) as { error?: unknown; result?: { isError?: boolean } };
    expect(body.error !== undefined || body.result?.isError === true).toBe(true);
  });

  it("explains a period whose start is after its end", async () => {
    const body = await callTool(ownerToken, "answer_business_question", {
      question: "monthly_revenue",
      from: "2026-05-01",
      to: "2026-04-01",
    });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("Swap them");
  });
});

describe("describe_schema", () => {
  it("lists the five tables with their keys and this company's row counts", async () => {
    const body = await callTool(ownerToken, "describe_schema");
    const tables = body.result?.structuredContent?.tables as {
      table: string;
      primaryKey: string;
      foreignKeys: string[];
      rowsForYourCompany: number;
    }[];
    expect(tables.map((t) => t.table)).toEqual(["categories", "customers", "products", "orders", "order_items"]);
    const items = tables.find((t) => t.table === "order_items")!;
    expect(items.primaryKey).toBe("PRIMARY KEY (org_id, order_id, line_no)");
    // The company is part of every foreign key.
    expect(items.foreignKeys.every((fk) => fk.startsWith("FOREIGN KEY (org_id,"))).toBe(true);
    expect(Object.fromEntries(tables.map((t) => [t.table, t.rowsForYourCompany]))).toEqual({
      categories: 2,
      customers: 3,
      products: 3,
      orders: 4,
      order_items: 6,
    });
  });

  it("adds the old spreadsheet only when asked", async () => {
    const body = await callTool(ownerToken, "describe_schema", { include_staging: true });
    const tables = body.result?.structuredContent?.tables as { table: string; rowsForYourCompany: number }[];
    expect(tables.at(-1)).toMatchObject({ table: "staging.flat_sales", rowsForYourCompany: 5 });
  });
});

describe("compare_designs", () => {
  it("customer_count: names over-count, emails don't", async () => {
    const body = await callTool(ownerToken, "compare_designs", { comparison: "customer_count" });
    const result = body.result?.structuredContent as { flat: Row[]; normalized: Row[] };
    expect(result.flat).toEqual([{ distinct_names: 4, distinct_emails: 3, distinct_email_city_pairs: 4 }]);
    expect(result.normalized).toEqual([{ customers: 3 }]);
  });

  it("customer_cities: the spreadsheet holds two cities for one customer", async () => {
    const body = await callTool(ownerToken, "compare_designs", { comparison: "customer_cities" });
    const result = body.result?.structuredContent as { flat: Row[]; differences: string[] };
    expect(result.flat).toEqual([
      {
        email: "alpha@example.com",
        names_in_spreadsheet: "Alpha Traders / Alpha Traders Pvt",
        cities_in_spreadsheet: "Hyderabad / Karachi",
        rows_holding_these_details: 3,
      },
    ]);
    expect(result.differences[0]).toContain("Alpha Traders in Hyderabad");
  });

  it("revenue_by_customer: the spreadsheet can't add up a row with list cells", async () => {
    const body = await callTool(ownerToken, "compare_designs", { comparison: "revenue_by_customer" });
    const result = body.result?.structuredContent as { flat: Row[]; normalized: Row[]; differences: string[] };
    expect(result.flat.find((r) => r.email === "alpha@example.com")).toEqual({
      email: "alpha@example.com",
      revenue: 460,
      rows_it_cannot_add_up: 1,
    });
    expect(result.normalized.find((r) => r.email === "alpha@example.com")?.revenue).toBe(710);
    expect(result.differences).toHaveLength(1);
  });
});

describe("tenant isolation: one company never sees another's sales", () => {
  it("gives a company with no data empty answers and a hint, not someone else's rows", async () => {
    expect(await ask(outsiderToken, "top_customers")).toEqual([]);
    const body = await callTool(outsiderToken, "answer_business_question", { question: "monthly_revenue" });
    expect(body.result?.content?.[0]?.text).toContain("no sales data loaded yet");

    const schema = await callTool(outsiderToken, "describe_schema");
    const counts = (schema.result?.structuredContent?.tables as { rowsForYourCompany: number }[]).map(
      (t) => t.rowsForYourCompany,
    );
    expect(counts).toEqual([0, 0, 0, 0, 0]);

    const compare = await callTool(outsiderToken, "compare_designs", { comparison: "customer_cities" });
    expect(compare.result?.structuredContent).toMatchObject({ flat: [], normalized: [] });
  });

  it("keeps the demo company's data (loaded by the migrations) out of every other company's answers", async () => {
    // The fixture company sees exactly its own 1010, not the demo's millions.
    const [totals] = await ask(ownerToken, "average_order_value");
    expect(totals).toMatchObject({ orders: 4, revenue: 1010 });
  });

  it("a member of two companies sees only the company their token is for", async () => {
    await addMember(outsider, owner.orgId, "member");
    const asOwnerCompany = await tokenFor(outsider, { orgId: owner.orgId });
    expect((await ask(asOwnerCompany, "average_order_value"))[0]).toMatchObject({ revenue: 1010 });
    // Same person, their own company: still nothing.
    expect(await ask(outsiderToken, "top_customers")).toEqual([]);
  });
});

describe("tools/list", () => {
  it("offers the sales and company tools, each with the right annotations", async () => {
    const response = await postMcp(ownerToken, "tools/list");
    const body = (await response.json()) as {
      result: { tools: { name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean } }[] };
    };
    const tools = body.result.tools;
    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        "answer_business_question",
        "compare_designs",
        "create_order",
        "describe_schema",
        "get_sales_summary",
        "list_company_members",
        "list_orders",
        // Step 7: the company itself.
        "list_my_companies",
        "get_company_settings",
        "update_company_settings",
        "invite_member",
        "remove_member",
        // Step 8: search by meaning.
        "search_sales_policy",
        "find_products",
        "add_policy_document",
        // Step 9: opens the order form.
        "prepare_order",
        // Step 10: the company playbook, served as a skill.
        "update_company_playbook",
        // Step 11: the draft order, kept in the user's UserState Durable Object.
        "add_to_draft",
        "view_draft",
        "clear_draft",
        "submit_draft",
        // Step 12: background order imports.
        "bulk_import_orders",
        "get_import_status",
        // Step 13: sales reports, built by the generate_sales_report Workflow.
        "start_sales_report",
        "get_report_status",
        "approve_report",
        // Step 14: the same report as an MCP task.
        "generate_sales_report",
        // Step 15: events, with list_recent_events as the fallback.
        "subscribe_to_events",
        "unsubscribe_from_events",
        "list_recent_events",
      ].sort(),
    );
    // Writes: an order, the settings, an invitation, a removal, a policy, the playbook.
    const WRITES = new Set([
      "create_order",
      "update_company_settings",
      "invite_member",
      "remove_member",
      "add_policy_document",
      "update_company_playbook",
      "add_to_draft",
      "clear_draft",
      "submit_draft",
      "bulk_import_orders",
      "start_sales_report",
      "approve_report",
      "generate_sales_report",
      // Step 15: the caller's own subscriptions, in their UserState.
      "subscribe_to_events",
      "unsubscribe_from_events",
    ]);
    // Destructive: replaces old settings, an old policy or an old playbook, or takes someone's access away.
    const DESTRUCTIVE = new Set(["update_company_settings", "remove_member", "add_policy_document", "update_company_playbook", "clear_draft"]);
    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint, tool.name).toBe(!WRITES.has(tool.name));
      expect(tool.annotations?.destructiveHint, tool.name).toBe(DESTRUCTIVE.has(tool.name));
      // create_order makes a new order on every call; add_to_draft adds the quantities again;
      // bulk_import_orders starts a new import. submit_draft IS idempotent: a repeat returns the order it already saved.
      expect(tool.annotations?.idempotentHint, tool.name).toBe(!["create_order", "add_to_draft", "bulk_import_orders", "start_sales_report", "generate_sales_report", "subscribe_to_events"].includes(tool.name));
    }
  });
});
