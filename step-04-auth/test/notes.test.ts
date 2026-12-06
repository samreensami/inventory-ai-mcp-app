import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createUser, MCP_URL, tokenFor } from "./helpers";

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

// Since step 4, /mcp needs a signed-in user. These step 2 and 3 tests all run
// as one freshly signed-up user, the admin of their own personal company.
let token = "";
beforeAll(async () => {
  token = await tokenFor(await createUser("Notes tester"));
});

/** Sends one tools/call request through the Worker, the way an MCP client would. */
async function callTool(name: string, args: Record<string, unknown>): Promise<ToolResponse> {
  const id = nextId++;
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        host: "localhost:8787",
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
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        host: "localhost:8787",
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

interface RpcResponse {
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

/** Sends any JSON-RPC request through the Worker, with the 2026-07-28 headers. */
async function rpc(method: string, params: Record<string, unknown>, mcpName?: string): Promise<RpcResponse> {
  const id = nextId++;
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        host: "localhost:8787",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": method,
        // resources/read repeats the URI in Mcp-Name, as tools/call repeats the tool name.
        ...(mcpName !== undefined && { "mcp-name": mcpName }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  const body = (await response.json()) as RpcResponse;
  expect(body.id).toBe(id);
  return body;
}

const readResource = (uri: string) => rpc("resources/read", { uri }, uri);

async function createNoteId(account: string, text: string, kind = "general"): Promise<string> {
  const created = await callTool("create_note", { account, kind, text });
  return created.result?.structuredContent?.id as string;
}

describe("notes as resources (note://{id})", () => {
  it("lists the template, lists a new note, and reads its text back", async () => {
    const templates = await rpc("resources/templates/list", {});
    const list = templates.result?.resourceTemplates as { uriTemplate: string; mimeType?: string }[];
    expect(list.map((t) => t.uriTemplate)).toContain("note://{id}");

    const id = await createNoteId("Lahore Mart", "Wants 20 cartons of tea before Eid.", "meeting");
    const uri = `note://${id}`;

    const listed = await rpc("resources/list", {});
    const resources = listed.result?.resources as { uri: string; name: string; title?: string; mimeType?: string }[];
    const entry = resources.find((r) => r.uri === uri);
    expect(entry).toMatchObject({ name: id, mimeType: "text/markdown" });
    expect(entry?.title).toContain("Lahore Mart");

    const read = await readResource(uri);
    expect(read.error).toBeUndefined();
    const contents = read.result?.contents as { uri: string; mimeType: string; text: string }[];
    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatchObject({ uri, mimeType: "text/markdown" });
    expect(contents[0]?.text).toContain("Lahore Mart");
    expect(contents[0]?.text).toContain("> Wants 20 cartons of tea before Eid.");
  });

  it("answers -32602 'not found' for a missing, malformed or deleted note", async () => {
    for (const uri of [`note://note_${crypto.randomUUID()}`, "note://123"]) {
      const read = await readResource(uri);
      expect(read.result).toBeUndefined();
      expect(read.error?.code).toBe(-32602);
    }

    const id = await createNoteId("Quetta Stores", "temporary");
    await callTool("delete_note", { id });
    expect((await readResource(`note://${id}`)).error?.code).toBe(-32602);
  });

  it("accepts a subscriptions/listen stream for resource list changes", async () => {
    const listen = await openListenStream();
    // The acknowledgement always comes first. It lists only the change types the
    // server advertises, so this proves resources.listChanged is declared.
    const ack = await listen.next();
    expect(ack.method).toBe("notifications/subscriptions/acknowledged");
    expect(ack.params?.notifications).toEqual({ resourcesListChanged: true });
    await listen.close();
    // Delivery itself (create_note -> list_changed on this stream) is checked by
    // hand with the two curl commands in NOTES.md, against `npm run dev`. The test
    // runner's fetch() can't let one request write to another request's stream
    // ("Cannot perform I/O on behalf of a different request"), but wrangler dev can.
  });
});

type PromptResult = { messages: { role: string; content: { type: string; text: string } }[] };
const getPrompt = (args: Record<string, string>) =>
  rpc("prompts/get", { name: "summarize_notes", arguments: args }, "summarize_notes");

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const listed = await rpc("prompts/list", {});
    const prompts = listed.result?.prompts as { name: string; arguments?: { name: string; required?: boolean }[] }[];
    const prompt = prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.arguments).toHaveLength(1);
    expect(prompt?.arguments?.[0]).toMatchObject({ name: "tag" });
    expect(prompt?.arguments?.[0]?.required).not.toBe(true);
  });

  it("tells the model to use the notes tools and resources", async () => {
    const got = await getPrompt({});
    expect(got.error).toBeUndefined();
    const { messages } = got.result as unknown as PromptResult;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");
    const text = messages[0]?.content.text ?? "";
    for (const word of ["list_notes", "nextCursor", "get_note", "note://{id}", "data"]) expect(text).toContain(word);
    expect(text).toContain("Use every note.");
  });

  it("reads the tag as a note kind or an account name", async () => {
    const byKind = (await getPrompt({ tag: "Meeting" })).result as unknown as PromptResult;
    expect(byKind.messages[0]?.content.text).toContain('kind is exactly "meeting"');

    const byAccount = (await getPrompt({ tag: "Karachi Foods" })).result as unknown as PromptResult;
    expect(byAccount.messages[0]?.content.text).toContain('account matches "Karachi Foods"');
  });

  it("rejects a tag that is too long", async () => {
    expect((await getPrompt({ tag: "x".repeat(101) })).error?.code).toBe(-32602);
  });

  it("autocompletes the tag with note kinds", async () => {
    const done = await rpc("completion/complete", {
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "tag", value: "f" },
    });
    expect(done.error).toBeUndefined();
    expect((done.result?.completion as { values: string[] }).values).toEqual(["follow_up"]);
  });
});

interface Notification {
  method: string;
  params?: { notifications?: Record<string, unknown> };
}

/** Opens a subscriptions/listen stream (Server-Sent Events) and reads one message at a time. */
async function openListenStream(): Promise<{ next(): Promise<Notification>; close(): Promise<void> }> {
  const controller = new AbortController();
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        host: "localhost:8787",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "subscriptions/listen",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: nextId++,
        method: "subscriptions/listen",
        params: {
          notifications: { resourcesListChanged: true },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    }),
  );
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";

  return {
    async next() {
      // SSE events end with a blank line; each data: line holds one JSON-RPC message.
      for (;;) {
        const end = buffer.indexOf("\n\n");
        if (end !== -1) {
          const event = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const data = event
            .split("\n")
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("");
          if (data) return JSON.parse(data) as Notification;
          continue; // a comment or keep-alive, not a message
        }
        const { value, done } = await reader.read();
        if (done) throw new Error("listen stream closed before the next message");
        buffer += value.replaceAll("\r\n", "\n");
      }
    },
    async close() {
      controller.abort();
      await reader.cancel().catch(() => {});
    },
  };
}

describe("tool annotations (what hosts use to decide when to ask the user)", () => {
  it("marks the read tools read-only and delete_note destructive", async () => {
    const tools = Object.fromEntries((await listTools()).map((t) => [t.name, t]));
    expect(Object.keys(tools).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);

    expect(tools.list_notes?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.get_note?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.create_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
    expect(tools.delete_note?.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.list_company_members?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });

    // Every tool declares the shape of its structured content.
    for (const tool of Object.values(tools)) expect(tool.outputSchema).toBeDefined();
  });
});
