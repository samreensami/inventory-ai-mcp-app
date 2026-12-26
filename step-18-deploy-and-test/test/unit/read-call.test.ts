import { describe, expect, it } from "vitest";
import { readCall } from "../../src/audit/call";

// Step 17, unit group 2: readCall names the call for the audit log before the
// MCP handler sees it. A mistake here is quiet: the tool still works, and the
// log is wrong.

const post = (body: string) => new Request("https://server.example/mcp", { method: "POST", body });
const rpc = (method: unknown, params?: unknown) => JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });

async function actionOf(body: string): Promise<string | null | undefined> {
  const read = await readCall(post(body));
  if ("refused" in read) throw new Error(`refused with ${read.refused.status}`);
  return read.call === null ? null : read.call.action;
}

describe("which call this is", () => {
  it("names the tool of a tools/call", async () => {
    expect(await actionOf(rpc("tools/call", { name: "create_order", arguments: { customer: "x" } }))).toBe("create_order");
  });

  it("names the two task methods that change something, and not the one that polls", async () => {
    expect(await actionOf(rpc("tasks/update", { taskId: "t" }))).toBe("tasks/update");
    expect(await actionOf(rpc("tasks/cancel", { taskId: "t" }))).toBe("tasks/cancel");
    expect(await actionOf(rpc("tasks/get", { taskId: "t" }))).toBeNull();
  });

  it("records nothing for lists, reads, or bodies that aren't a call", async () => {
    for (const body of [rpc("tools/list"), rpc("resources/read", { uri: "ui://x" }), rpc(7), "null", "7", "not json", ""]) {
      expect(await actionOf(body), body).toBeNull();
    }
  });

  it("never stores a caller's own text as a tool name", async () => {
    const names = ["Create_Order", "drop table orders", "a".repeat(65), "create_order\nfake line", "", 7, null, undefined];
    for (const name of names) expect(await actionOf(rpc("tools/call", { name })), String(name)).toBe("unknown");
    expect(await actionOf(rpc("tools/call"))).toBe("unknown");
    expect(await actionOf(rpc("tools/call", null))).toBe("unknown");
  });
});

describe("the request it passes on", () => {
  it("still has its whole body, Urdu text included", async () => {
    const body = rpc("tools/call", { name: "list_orders", arguments: { customer: "احمد ٹریڈرز" } });
    const read = await readCall(post(body));
    if ("refused" in read) throw new Error("refused");
    expect(await read.request.text()).toBe(body);
  });

  it("isn't read at all unless it is a POST", async () => {
    const request = new Request("https://server.example/mcp");
    expect(await readCall(request)).toEqual({ request, call: null });
  });

  it("is refused as a list of calls (400), and over 4 MB (413)", async () => {
    const list = await readCall(post(`[${rpc("tools/call", { name: "list_orders" })}]`));
    expect("refused" in list && list.refused.status).toBe(400);
    const big = await readCall(post("x".repeat(4 * 1024 * 1024 + 1)));
    expect("refused" in big && big.refused.status).toBe(413);
    // The control: exactly 4 MB is let through.
    expect("refused" in (await readCall(post("x".repeat(4 * 1024 * 1024))))).toBe(false);
  });
});

it("a call starts with no outcome, and tells whoever is waiting once it is noted", async () => {
  const read = await readCall(post(rpc("tools/call", { name: "list_orders" })));
  if ("refused" in read || !read.call) throw new Error("expected a call");
  expect(read.call.outcome).toBeNull();
  read.call.note("refused");
  await read.call.noted;
  expect(read.call.outcome).toBe("refused");
});
