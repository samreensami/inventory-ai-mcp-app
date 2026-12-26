import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type TestUser, type ToolBody, callConfirmed, callTool, createUser, postTool, tokenFor } from "../helpers";
import { ownerSql } from "../owner-db";
import { seedFixture } from "../sales-fixture";
import { commitAnswerLost, databaseDown } from "./outages";

// Step 17, integration group 2: the sales database stops answering. The rule:
// say so, name no internals, and never leave the user with two orders.

const text = (body: ToolBody) => body.result?.content?.[0]?.text ?? "";
const ORDER = { customer: "Beta Stores", order_date: "2026-05-10", items: [{ product: "Tea 1kg", quantity: 2 }] };

let user: TestUser;
let token: string;

const orders = async () => (await ownerSql<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [user.orgId]))[0]!.n;

beforeAll(async () => {
  user = await createUser("Outage company");
  await seedFixture(user.orgId);
  token = await tokenFor(user);
});

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reads", () => {
  it("down before the tool runs: 503 with a retry time, not a 401 that would send the user to sign in again", async () => {
    databaseDown();
    const response = await postTool(token, "list_orders");
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(await response.text()).not.toMatch(/ECONNREFUSED|postgres|stockroom_connector/);
  });

  it.each([
    ["list_orders", {}],
    ["get_sales_summary", { group_by: "month" }],
    ["answer_business_question", { question: "monthly_revenue" }],
    ["compare_designs", { comparison: "customer_count" }],
    ["describe_schema", {}],
    ["prepare_order", {}],
    ["get_company_settings", {}],
    ["get_import_status", {}],
    ["get_report_status", {}],
    ["list_recent_events", {}],
  ] as [string, Record<string, unknown>][])("%s, down while it runs: a clear error, never an empty answer", async (tool, args) => {
    const fault = databaseDown(1);
    const body = await callTool(token, tool, args);
    expect(fault.refused(), "the outage must hit the tool itself").toBeGreaterThan(0);
    expect(body.result?.isError, text(body)).toBe(true);
    expect(text(body)).toMatch(/did not respond/);
    expect(text(body)).toMatch(/again/i);
    expect(JSON.stringify(body)).not.toMatch(/ECONNREFUSED|postgres|stockroom_connector|SELECT/);
  });

  it("works again as soon as the database does", async () => {
    databaseDown(1);
    expect((await callTool(token, "list_orders")).result?.isError).toBe(true);
    vi.restoreAllMocks();
    expect((await callTool(token, "list_orders")).result?.isError).toBeFalsy();
  });
});

describe("create_order", () => {
  it("no connection: nothing is saved, and the model is told to look before trying again", async () => {
    const before = await orders();
    databaseDown(1);
    const body = await callTool(token, "create_order", ORDER);
    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("call list_orders");
    expect(await orders()).toBe(before);
  });

  it("the answer to COMMIT is lost: the order IS saved, so it must not say that nothing was", async () => {
    const before = await orders();
    const fault = commitAnswerLost();
    const body = await callTool(token, "create_order", ORDER);
    expect(fault.lost()).toBe(true);
    expect(await orders()).toBe(before + 1);
    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("may not have been saved");
    expect(text(body)).toContain("call list_orders");
    expect(text(body)).not.toContain("Nothing was saved");
  });
});

describe("submit_draft never saves the same draft twice", () => {
  const draft = () => callTool(token, "add_to_draft", { customer: "Gamma Mart", order_date: "2026-05-11", items: [{ product: "Tea 1kg", quantity: 3 }] });

  beforeEach(async () => {
    await callConfirmed(token, "clear_draft");
    expect((await draft()).result?.isError).toBeFalsy();
  });

  it("saved, but the answer was lost: a second submit is refused until the user has checked", { timeout: 30_000 }, async () => {
    const before = await orders();
    const fault = commitAnswerLost();
    const first = await callTool(token, "submit_draft");
    expect(fault.lost()).toBe(true);
    expect(text(first)).toContain("may or may not have been saved");
    vi.restoreAllMocks();

    const again = await callTool(token, "submit_draft");
    expect(again.result?.isError).toBe(true);
    expect(text(again)).toContain("list_orders");
    expect(await orders()).toBe(before + 1);
    // The draft can't be changed into a second order either; clearing it is the way out.
    expect((await draft()).result?.isError).toBe(true);
    await callConfirmed(token, "clear_draft");
    expect(text(await callTool(token, "submit_draft"))).toContain("no draft order");
    expect(await orders()).toBe(before + 1);
  });

  it("not saved: the draft is kept, and saves once after the user confirms it isn't there", { timeout: 30_000 }, async () => {
    const before = await orders();
    databaseDown(1);
    expect(text(await callTool(token, "submit_draft"))).toContain("The draft is kept");
    vi.restoreAllMocks();
    expect(await orders()).toBe(before);

    expect((await callTool(token, "submit_draft")).result?.isError).toBe(true);
    const saved = await callTool(token, "submit_draft", { confirm_not_saved: true });
    expect(saved.result?.isError, text(saved)).toBeFalsy();
    expect(await orders()).toBe(before + 1);
  });
});
