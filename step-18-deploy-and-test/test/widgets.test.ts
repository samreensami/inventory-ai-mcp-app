import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { MAX_STRUCTURED_CHARS, structuredSize } from "../src/widgets/payload";
import { MAX_CHOICES } from "../src/sales/order-form";
import { ORDERS_TABLE, ORDER_FORM, TASK_STATUS, SALES_CHART, WIDGETS } from "../src/widgets/resources";
import { firstGroupsNote } from "../widgets/shared/format";
import { type TestUser, callTool, createUser, expectMissingScope, postMcp, postTool, tokenFor } from "./helpers";
import { seedFixture } from "./sales-fixture";

// Step 9: the MCP Apps widgets. These check what a host sees: the tool's link
// to its widget, the ui:// resource itself, the text that stands in for the
// widget where a host shows no apps, the payload budget, and that the calls a
// widget makes back through the host get the same company checks as any other.

let owner: TestUser; // the company with the fixture's 4 orders (F-1 to F-4)
let ownerToken: string;
let outsider: TestUser; // another company, with no orders
let outsiderToken: string;

beforeAll(async () => {
  owner = await createUser("Widget owner");
  outsider = await createUser("Widget outsider");
  await seedFixture(owner.orgId);
  ownerToken = await tokenFor(owner);
  outsiderToken = await tokenFor(outsider);
});

/** Names that only the owner's data contains. */
const OWNER_MARKERS = ["F-1", "F-2", "F-3", "F-4", "Alpha Traders", "Beta Stores", "Gamma Mart"];

interface ListedTool {
  name: string;
  _meta?: { ui?: { resourceUri?: string } };
}

interface ReadResult {
  result?: { contents?: { uri: string; mimeType?: string; text?: string }[] };
  error?: { code: number; message: string };
}

async function readResource(token: string, uri: string): Promise<ReadResult> {
  // A resources/read carries its URI in the Mcp-Name header too (2026-07-28 HTTP transport), as clients send it.
  const response = await postMcp(token, "resources/read", { uri }, uri);
  expect(response.status).toBe(200);
  return (await response.json()) as ReadResult;
}

describe("the link from list_orders to the OrdersTable widget", () => {
  it("tools/list gives list_orders the widget's ui:// URI in _meta.ui.resourceUri", async () => {
    const body = (await (await postMcp(ownerToken, "tools/list")).json()) as { result: { tools: ListedTool[] } };
    const listOrders = body.result.tools.find((tool) => tool.name === "list_orders");
    expect(listOrders?._meta?.ui?.resourceUri).toBe(ORDERS_TABLE.uri);
    // Only the tools that have a widget carry the link, each to its own widget.
    const linked = Object.fromEntries(
      body.result.tools.filter((tool) => tool._meta?.ui?.resourceUri).map((tool) => [tool.name, tool._meta?.ui?.resourceUri]),
    );
    expect(linked).toEqual({
      list_orders: ORDERS_TABLE.uri,
      get_sales_summary: SALES_CHART.uri,
      prepare_order: ORDER_FORM.uri,
      generate_sales_report: TASK_STATUS.uri,
    });
  });

  it("nothing in the tool list is specific to one client", async () => {
    const text = await (await postMcp(ownerToken, "tools/list")).text();
    expect(text).not.toMatch(/openai/i);
  });
});

describe("the ui:// resources", () => {
  it("resources/list offers each widget as an MCP App", async () => {
    const body = (await (await postMcp(ownerToken, "resources/list")).json()) as {
      result: { resources: { uri: string; mimeType?: string }[] };
    };
    expect(body.result.resources.map((r) => r.uri).sort()).toEqual(WIDGETS.map((w) => w.uri).sort());
    for (const resource of body.result.resources) expect(resource.mimeType, resource.uri).toBe(RESOURCE_MIME_TYPE);
  });

  for (const widget of WIDGETS) {
    it(`serves ${widget.name} as one self-contained HTML file, within the size budget`, async () => {
      const body = await readResource(ownerToken, widget.uri);
      const [content] = body.result?.contents ?? [];
      expect(content?.uri).toBe(widget.uri);
      expect(content?.mimeType).toBe(RESOURCE_MIME_TYPE);
      const html = content?.text ?? "";
      expect(html.toLowerCase().startsWith("<!doctype html>")).toBe(true);
      // Everything is inlined: hosts block outside loads, so one would render blank.
      expect(html).not.toMatch(/<(?:script|link|img)\b[^>]*\b(?:src|href)\s*=\s*["']?(?!data:)/i);
      expect(html).not.toMatch(/openai/i);
      expect(new TextEncoder().encode(html).length).toBeLessThanOrEqual(512_000);
    });

    it(`gives every company the same ${widget.name} bytes, so the HTML can hold no company's data`, async () => {
      const mine = await readResource(ownerToken, widget.uri);
      const theirs = await readResource(outsiderToken, widget.uri);
      expect(theirs.result?.contents?.[0]?.text).toBe(mine.result?.contents?.[0]?.text);
      const html = mine.result?.contents?.[0]?.text ?? "";
      for (const marker of [...OWNER_MARKERS, owner.orgId, owner.email]) expect(html, marker).not.toContain(marker);
    });
  }

  it("needs a signed-in caller, like every other request", async () => {
    const response = await postMcp(undefined, "resources/read", { uri: ORDERS_TABLE.uri }, ORDERS_TABLE.uri);
    expect(response.status).toBe(401);
  });
});

describe("the text behind the widget (for hosts that show no apps)", () => {
  it("list_orders still returns a full text summary next to the structured page", async () => {
    const body = await callTool(ownerToken, "list_orders");
    const text = body.result?.content?.[0]?.text ?? "";
    expect(body.result?.structuredContent?.orders).toHaveLength(4);
    // Every order the table shows is in the text too.
    for (const orderNo of ["F-1", "F-2", "F-3", "F-4"]) expect(text).toContain(orderNo);
    expect(text).toContain("4 match in all");
  });
});

describe("payload budget", () => {
  it("the largest possible page of orders fits well under the host's cap", () => {
    // 50 orders (the most page_size allows), each with a 200-character customer
    // name (the longest the tools accept) and the longest totals, plus a cursor
    // at its 600-character maximum.
    const order = {
      order_id: "00000000-0000-0000-0000-000000000000",
      order_no: "SO-9999999999",
      order_date: "2026-12-31",
      customer: "W".repeat(200),
      lines: 50,
      total: 99_999_999_999.99,
    };
    const page = {
      orders: Array.from({ length: 50 }, () => order),
      next_cursor: "c".repeat(600),
      matching: { orders: 2_147_483_647, revenue: 99_999_999_999_999.99 },
    };
    expect(structuredSize(page)).toBeLessThan(MAX_STRUCTURED_CHARS / 5);
  });
});

describe("the widget's own calls (callServerTool) are checked like the model's", () => {
  it("Show more with the owner's cursor, sent by another company, finds none of the owner's orders", async () => {
    // What the widget does: the first page, then list_orders again with next_cursor.
    const first = await callTool(ownerToken, "list_orders", { page_size: 1 });
    const cursor = first.result?.structuredContent?.next_cursor;
    expect(typeof cursor).toBe("string");

    const mine = await callTool(ownerToken, "list_orders", { page_size: 1, cursor });
    expect(mine.result?.structuredContent?.orders).toHaveLength(1);

    // The same request from the outsider's widget: same cursor, their own token.
    const theirs = await callTool(outsiderToken, "list_orders", { page_size: 1, cursor });
    const text = JSON.stringify(theirs);
    for (const marker of [...OWNER_MARKERS, owner.orgId, owner.email]) expect(text, marker).not.toContain(marker);
  });

  it("a widget can't name the company: list_orders refuses an org_id argument", async () => {
    const body = await callTool(outsiderToken, "list_orders", { org_id: owner.orgId });
    expect(body.result?.isError || body.error).toBeTruthy();
    expect(JSON.stringify(body)).not.toContain("Alpha Traders");
  });
});

describe("SalesChart: get_sales_summary", () => {
  it("the note under a cut chart says 1 group, and 2 groups", async () => {
    expect(firstGroupsNote(1, "en")).toBe("Showing the first 1 group. Ask for a higher limit or fewer dates to see more.");
    expect(firstGroupsNote(2, "en")).toContain("the first 2 groups.");
    // What ChatGPT did on 2026-12-29: a limit of 1 cuts the months, so the note shows.
    const cut = await callTool(ownerToken, "get_sales_summary", { group_by: "month", limit: 1 });
    expect(cut.result?.structuredContent).toMatchObject({ truncated: true });
  });

  it("still returns a full text summary next to the rows the chart draws", async () => {
    const body = await callTool(ownerToken, "get_sales_summary", { group_by: "month" });
    const text = body.result?.content?.[0]?.text ?? "";
    expect(text).toContain("4 orders");
    // Every month the chart draws is in the text too.
    for (const month of ["2026-01", "2026-03", "2026-04"]) expect(text).toContain(month);
  });

  it("the chart's Month / Product / Customer switch, from another company, finds none of the owner's sales", async () => {
    // What the switch sends: the same call with another group_by.
    for (const group_by of ["month", "product", "customer"]) {
      const theirs = await callTool(outsiderToken, "get_sales_summary", { group_by });
      const text = JSON.stringify(theirs);
      for (const marker of ["Alpha Traders", "Beta Stores", "Gamma Mart", "Rice 5kg", "Tea 1kg", owner.orgId]) {
        expect(text, `${group_by}: ${marker}`).not.toContain(marker);
      }
    }
  });
});

describe("OrderForm: prepare_order, then create_order from the widget", () => {
  it("prepare_order lists the company's own customers and products and keeps the draft, saving nothing", async () => {
    const before = (await callTool(ownerToken, "list_orders")).result?.structuredContent?.matching as { orders: number };
    const body = await callTool(ownerToken, "prepare_order", {
      customer: "alpha@example.com",
      items: [{ product: "Tea 1kg", quantity: 3 }],
    });
    expect(body.result?.isError).toBeFalsy();
    const data = body.result?.structuredContent as {
      customers: { name: string; email: string }[];
      products: { name: string; list_price: number }[];
      draft: { customer: string | null; items: unknown[] };
      can_create: boolean;
    };
    expect(data.customers.map((c) => c.email).sort()).toEqual(["alpha@example.com", "beta@example.com", "gamma@example.com"]);
    expect(data.products.map((p) => p.name).sort()).toEqual(["Flour 10kg", "Rice 5kg", "Tea 1kg"]);
    expect(data.draft).toEqual({ customer: "alpha@example.com", order_date: null, items: [{ product: "Tea 1kg", quantity: 3 }] });
    expect(data.can_create).toBe(true);
    // The text a host without apps shows: the draft, and what can be picked.
    const text = body.result?.content?.[0]?.text ?? "";
    expect(text).toContain("Nothing has been saved");
    expect(text).toContain("Tea 1kg x 3");
    expect(text).toContain("Gamma Mart <gamma@example.com>");
    // Opening the form wrote nothing.
    const after = (await callTool(ownerToken, "list_orders")).result?.structuredContent?.matching as { orders: number };
    expect(after.orders).toBe(before.orders);
  });

  it("tells the form when the connection can't create orders (no sales:write)", async () => {
    const readOnly = await tokenFor(owner, { scopes: ["sales:read"] });
    const body = await callTool(readOnly, "prepare_order");
    expect(body.result?.structuredContent?.can_create).toBe(false);
    expect(body.result?.content?.[0]?.text).toContain("can't create orders");
    // And the widget's create_order call is refused by the server too, not only by the form.
    await expectMissingScope(await postTool(readOnly, "create_order", { customer: "alpha@example.com", items: [{ product: "Tea 1kg", quantity: 1 }] }), "sales:write");
  });

  it("Place order (create_order through the host) records one order, priced by the server", async () => {
    // Exactly the arguments the form sends: the customer's email, the date, the lines.
    const body = await callTool(ownerToken, "create_order", {
      customer: "gamma@example.com",
      order_date: "2026-05-01",
      items: [{ product: "Rice 5kg", quantity: 2 }],
    });
    expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
    const order = body.result?.structuredContent as { order_no: string; customer: string; total: number };
    expect(order.customer).toBe("Gamma Mart");
    // 2 x the list price of 120: the server's price, whatever the form estimated.
    expect(order.total).toBe(240);
    const listed = await callTool(ownerToken, "list_orders", { customer: "gamma@example.com", from: "2026-05-01", to: "2026-05-01" });
    expect(JSON.stringify(listed)).toContain(order.order_no);
  });

  it("the same Place order from another company's form can't reach the owner's customers or write to the owner", async () => {
    const before = (await callTool(ownerToken, "list_orders")).result?.structuredContent?.matching as { orders: number };
    // The outsider's form can only list the outsider's own (empty) lists...
    const form = await callTool(outsiderToken, "prepare_order", { customer: "alpha@example.com", items: [{ product: "Rice 5kg", quantity: 1 }] });
    const data = form.result?.structuredContent as { customers: unknown[]; products: unknown[] };
    expect(data.customers).toEqual([]);
    expect(data.products).toEqual([]);
    // ...and a hand-made create_order naming the owner's customer finds nobody.
    const attempt = await callTool(outsiderToken, "create_order", { customer: "alpha@example.com", items: [{ product: "Rice 5kg", quantity: 1 }] });
    expect(attempt.result?.isError).toBe(true);
    expect(attempt.result?.content?.[0]?.text).toContain("Nothing was saved");
    expect(JSON.stringify(attempt)).not.toContain("Alpha Traders");
    const after = (await callTool(ownerToken, "list_orders")).result?.structuredContent?.matching as { orders: number };
    expect(after.orders).toBe(before.orders);
  });
});

describe("payload budget for the chart and the form", () => {
  it("the largest sales summary (50 groups of long names) fits well under the cap", () => {
    const row = { product: "P".repeat(200), category: "C".repeat(200), units: 2_147_483_647, revenue: 99_999_999_999.99 };
    const summary = {
      group_by: "product",
      from: "2026-01-01",
      to: "2026-12-31",
      totals: { orders: 2_147_483_647, revenue: 99_999_999_999_999.99, average_order_value: 99_999_999.99 },
      rows: Array.from({ length: 50 }, () => row),
      truncated: true,
    };
    expect(structuredSize(summary)).toBeLessThan(MAX_STRUCTURED_CHARS / 3);
  });

  it(`the order form's lists, at ${MAX_CHOICES} long customers and products and a full draft, fit under the cap`, () => {
    const choices = {
      customers: Array.from({ length: MAX_CHOICES }, () => ({ name: "N".repeat(200), email: `${"e".repeat(242)}@example.com` })),
      products: Array.from({ length: MAX_CHOICES }, () => ({ name: "P".repeat(200), list_price: 9_999_999_999.99 })),
      truncated: { customers: true, products: true },
      draft: { customer: "N".repeat(200), order_date: "2026-12-31", items: Array.from({ length: 50 }, () => ({ product: "P".repeat(200), quantity: 10_000 })) },
      can_create: true,
    };
    expect(structuredSize(choices)).toBeLessThan(MAX_STRUCTURED_CHARS);
  });
});

describe("descriptions that route each request to the right widget", () => {
  // The model only sees the descriptions when it chooses a tool, so each
  // widget tool says what it is for and points to the other two. These checks
  // keep those pointers from being lost in a later edit. (Whether the model
  // really picks well is checked by hand in Claude and ChatGPT, with the test
  // prompts from this step.)
  async function descriptions(): Promise<Record<string, string>> {
    const body = (await (await postMcp(ownerToken, "tools/list")).json()) as { result: { tools: { name: string; description?: string }[] } };
    return Object.fromEntries(body.result.tools.map((tool) => [tool.name, tool.description ?? ""]));
  }

  it("each widget tool names its own kind of request and the other widget tools", async () => {
    const d = await descriptions();
    const routes: [tool: string, ownWords: RegExp, others: string[]][] = [
      ["list_orders", /individual sales orders/, ["get_sales_summary", "prepare_order"]],
      ["get_sales_summary", /trend.*ranking|chart/s, ["list_orders", "answer_business_question"]],
      ["prepare_order", /enter a new sales order/, ["create_order", "list_orders"]],
    ];
    for (const [tool, ownWords, others] of routes) {
      expect(d[tool], tool).toMatch(ownWords);
      for (const other of others) expect(d[tool], `${tool} should point to ${other}`).toContain(other);
    }
  });

  it("the tools that overlap with a widget tool send the model to it", async () => {
    const d = await descriptions();
    // Unconfirmed orders go to the form; the form's own call isn't repeated.
    expect(d.create_order).toContain("prepare_order");
    expect(d.create_order).toMatch(/don't call it again/);
    // Monthly revenue and top products or customers go to the chart.
    expect(d.answer_business_question).toContain("get_sales_summary");
  });

  it("stay short enough to keep the tool list small", async () => {
    for (const [tool, text] of Object.entries(await descriptions())) {
      expect(text.length, tool).toBeLessThanOrEqual(1_000);
    }
  });
});
