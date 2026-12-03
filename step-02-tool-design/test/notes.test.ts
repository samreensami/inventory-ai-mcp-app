import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

// Just the parts of the JSON-RPC response these tests read.
interface ToolResponse {
  id: number;
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
  };
  error?: { code: number; message: string };
}

let nextId = 1;

/** Sends one tools/call request through the Worker, the way an MCP client would. */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResponse> {
  const id = nextId++;
  const response = await exports.default.fetch(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        // The 2026-07-28 spec repeats the method and tool name in headers,
        // and every request carries its own protocol version (there is no handshake).
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  expect(response.status).toBe(200);
  const body = (await response.json()) as ToolResponse;
  expect(body.id).toBe(id);
  return body;
}

/** Asks the server for its tool list, the way a host does before showing tools. */
async function listTools(): Promise<
  { name: string; annotations?: Record<string, boolean>; outputSchema?: unknown }[]
> {
  const response = await exports.default.fetch(
    new Request("https://example.com/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "tools/list",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  const body = (await response.json()) as {
    result: { tools: { name: string; annotations?: Record<string, boolean>; outputSchema?: unknown }[] };
  };
  return body.result.tools;
}

/** A success has both a short text summary and structured content. */
function expectTextAndStructured(body: ToolResponse): void {
  expect(body.result?.isError).toBeFalsy();
  expect(body.result?.content?.[0]?.type).toBe("text");
  expect(body.result?.content?.[0]?.text.length).toBeGreaterThan(0);
  expect(body.result?.structuredContent).toBeDefined();
}

/** A recoverable error is a tool result (isError), never a JSON-RPC error, and its text names the problem. */
function expectToolError(body: ToolResponse, mentions: string): void {
  expect(body.error).toBeUndefined();
  expect(body.result?.isError).toBe(true);
  expect(body.result?.content?.[0]?.text).toContain(mentions);
}

describe("notes tools (stored in Workers KV)", () => {
  it("creates, reads, lists and deletes a note across separate requests", async () => {
    // Each call is its own request with its own server, so the note can only
    // survive between them because it is stored in KV, not in memory.
    const created = await callTool("create_note", {
      account: "Karachi Foods",
      kind: "call",
      text: "Called Ali, wants a price list on Friday.",
    });
    expect(created.result?.isError).toBeFalsy();
    const id = created.result?.structuredContent?.id as string;
    expect(id).toMatch(/^note_[0-9a-f-]{36}$/);

    const got = await callTool("get_note", { id });
    expect(got.result?.structuredContent).toMatchObject({
      id,
      account: "Karachi Foods",
      kind: "call",
      text: "Called Ali, wants a price list on Friday.",
    });

    const listed = await callTool("list_notes", {});
    const notes = listed.result?.structuredContent?.notes as { id: string }[];
    expect(notes.map((n) => n.id)).toContain(id);

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result?.structuredContent).toEqual({ deleted: true, id });

    const gone = await callTool("get_note", { id });
    expect(gone.result?.isError).toBe(true);
  });

  it("lists the newest note first and pages with nextCursor", async () => {
    const first = await callTool("create_note", { account: "A Traders", text: "older" });
    // Make sure the second note gets a later timestamp.
    await new Promise((r) => setTimeout(r, 5));
    const second = await callTool("create_note", { account: "B Traders", text: "newer" });

    const page1 = await callTool("list_notes", { limit: 1 });
    const page1Notes = page1.result?.structuredContent?.notes as { id: string }[];
    expect(page1Notes).toHaveLength(1);
    expect(page1Notes[0]?.id).toBe(second.result?.structuredContent?.id);

    const cursor = page1.result?.structuredContent?.nextCursor as string;
    expect(cursor).toBeTruthy();
    const page2 = await callTool("list_notes", { limit: 1, cursor });
    const page2Notes = page2.result?.structuredContent?.notes as { id: string }[];
    expect(page2Notes[0]?.id).toBe(first.result?.structuredContent?.id);
  });

  it("returns a recoverable error for a note that does not exist", async () => {
    const id = `note_${crypto.randomUUID()}`;
    const got = await callTool("get_note", { id });
    expect(got.result?.isError).toBe(true);
    expect(got.result?.content?.[0]?.text).toContain("list_notes");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result?.isError).toBe(true);
    expect(deleted.result?.content?.[0]?.text).toContain("list_notes");
  });

  it("rejects bad input with a tool error that names the field", async () => {
    expectToolError(await callTool("get_note", { id: "123" }), "list_notes");
    expectToolError(await callTool("delete_note", { id: "123" }), "list_notes");
    expectToolError(await callTool("create_note", { account: "", text: "x" }), "account");
    expectToolError(await callTool("create_note", { account: "X", text: "x", kind: "lunch" }), "kind");
    expectToolError(await callTool("create_note", { account: "X", text: "x".repeat(2001) }), "text");
    expectToolError(await callTool("list_notes", { limit: 51 }), "limit");
  });

  it("tells the model how to start over after a cursor that finds nothing", async () => {
    // Production KV may reject a made-up cursor (a tool error); local KV returns
    // an empty page. Either way the model must be told to call without a cursor.
    const body = await callTool("list_notes", { cursor: "not-a-real-cursor" });
    expect(body.error).toBeUndefined();
    expect(body.result?.content?.[0]?.text).toContain("without a cursor");
  });

  it("returns a text summary and structured content from every tool", async () => {
    const created = await callTool("create_note", { account: "C Traders", text: "check stock" });
    expectTextAndStructured(created);
    const id = created.result?.structuredContent?.id as string;
    expectTextAndStructured(await callTool("get_note", { id }));
    expectTextAndStructured(await callTool("list_notes", {}));
    expectTextAndStructured(await callTool("delete_note", { id }));
  });
});

describe("tool annotations (what hosts use to decide when to ask the user)", () => {
  it("marks the read tools read-only and delete_note destructive", async () => {
    const tools = Object.fromEntries((await listTools()).map((t) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual(["create_note", "delete_note", "get_note", "list_notes"]);

    expect(tools.list_notes?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.get_note?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.create_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(tools.delete_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });

    // Every tool declares the shape of its structured content.
    for (const tool of Object.values(tools)) expect(tool.outputSchema).toBeDefined();
  });
});
