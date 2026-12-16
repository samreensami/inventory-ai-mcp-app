import { RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { beforeAll, describe, expect, it } from "vitest";
import { MAX_STRUCTURED_CHARS, structuredSize } from "../src/widgets/payload";
import { ORDERS_TABLE, WIDGETS } from "../src/widgets/resources";
import { type TestUser, callTool, createUser, postMcp, tokenFor } from "./helpers";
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
    // Only the tools that have a widget carry the link.
    const linked = body.result.tools.filter((tool) => tool._meta?.ui?.resourceUri).map((tool) => tool.name);
    expect(linked).toEqual(["list_orders"]);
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

  it("serves the OrdersTable as one self-contained HTML file, within the size budget", async () => {
    const body = await readResource(ownerToken, ORDERS_TABLE.uri);
    const [content] = body.result?.contents ?? [];
    expect(content?.uri).toBe(ORDERS_TABLE.uri);
    expect(content?.mimeType).toBe(RESOURCE_MIME_TYPE);
    const html = content?.text ?? "";
    expect(html.toLowerCase().startsWith("<!doctype html>")).toBe(true);
    // Everything is inlined: hosts block outside loads, so one would render blank.
    expect(html).not.toMatch(/<(?:script|link|img)\b[^>]*\b(?:src|href)\s*=\s*["']?(?!data:)/i);
    expect(html).not.toMatch(/openai/i);
    expect(new TextEncoder().encode(html).length).toBeLessThanOrEqual(512_000);
  });

  it("gives every company the same bytes, so the HTML can hold no company's data", async () => {
    const mine = await readResource(ownerToken, ORDERS_TABLE.uri);
    const theirs = await readResource(outsiderToken, ORDERS_TABLE.uri);
    expect(theirs.result?.contents?.[0]?.text).toBe(mine.result?.contents?.[0]?.text);
    const html = mine.result?.contents?.[0]?.text ?? "";
    for (const marker of [...OWNER_MARKERS, owner.orgId, owner.email]) expect(html, marker).not.toContain(marker);
  });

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
