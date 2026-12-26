import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env, tracing } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ERROR_TYPES, OUTCOMES } from "../src/audit/call";
import { describeSql } from "../src/db/tenant";
import { parseImportCsv } from "../src/imports/csv";
import { IMPORT_QUEUE, type ImportMessage, importMessageSchema } from "../src/imports/message";
import worker from "../src/index";
import { logLine } from "../src/log";
import { reportParamsSchema } from "../src/reports/message";
import { currentTrace, inSpan } from "../src/trace";
import { databaseDown, replaceBinding } from "./failures/outages";
import { type TestUser, callConfirmed, callTool, createUser, postTool, tokenFor } from "./helpers";
import { seedFixture } from "./sales-fixture";

// Step 17, instruction 5: the logs and spans you will need when something
// breaks. Two promises: they say enough to find the fault, and they never
// hold what a customer typed or a secret.
//
// These tests see what our code hands to the tracing API. Whether the
// dashboard shows it can only be checked after a deploy (OBSERVABILITY.md).

interface SpanRecord {
  name: string;
  attributes: Record<string, unknown>;
  links: string[];
  failed: boolean;
}

const PERIOD = { group_by: "month", from: "2026-01-01", to: "2026-12-31" };

let user: TestUser;
let token: string;
let undo: (() => void)[] = [];

beforeAll(async () => {
  user = await createUser("Observability company");
  await seedFixture(user.orgId);
  token = await tokenFor(user);
});

afterEach(() => {
  for (const restore of undo) restore();
  undo = [];
  vi.restoreAllMocks();
});

/** Every log line written from now on, as text. */
function watchLogs(): string[] {
  const lines: string[] = [];
  for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...parts) => void lines.push(parts.join(" ")));
  return lines;
}

/**
 * Every span opened from now on, ours and the `agents` package's (it traces
 * the MCP handler itself). The real tracing API still runs underneath.
 */
function watchSpans(): SpanRecord[] {
  const spans: SpanRecord[] = [];
  for (const method of ["enterSpan", "startActiveSpan"] as const) {
    const real = tracing[method].bind(tracing);
    vi.spyOn(tracing, method).mockImplementation(((name: string, callback: (span: Span) => unknown) =>
      real(name, (span: Span) => {
        const record: SpanRecord = { name, attributes: {}, links: [], failed: false };
        spans.push(record);
        const note: Record<string, (...args: never[]) => void> = {
          setAttribute: (key: string, value: unknown) => void (record.attributes[key] = value),
          setAttributes: (all: Record<string, unknown>) => void Object.assign(record.attributes, all),
          recordException: (exception: unknown) => void (record.attributes.exception = JSON.stringify(exception)),
          updateName: (text: string) => void (record.name = text),
          addLink: (link: TracingSpanLink) => void record.links.push(link.context.traceId),
          setStatus: (status: TracingSpanStatus) => void (record.failed ||= status.code === "error"),
        };
        const copy: Span = new Proxy(span, {
          get(target, key) {
            const value: unknown = Reflect.get(target, key, target);
            if (typeof value !== "function") return value;
            return (...args: never[]) => {
              note[String(key)]?.(...args);
              const result: unknown = value.apply(target, args);
              return result === target ? copy : result;
            };
          },
        });
        return callback(copy);
      })) as typeof tracing.enterSpan);
  }
  return spans;
}

const ofEvent = (lines: string[], event: string) =>
  lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.event === event && (l.orgId === user.orgId || l.orgId === undefined));

/** The audit line is written beside the answer, so it can come a moment later. */
const auditLine = (lines: string[], action: string) =>
  vi.waitFor(() => {
    const line = ofEvent(lines, "audit").find((l) => l.action === action);
    expect(line).toBeDefined();
    return line!;
  }, 5000);

describe("one JSON line per tool call", () => {
  it("has the tool, the user, the duration and the result, and no error type when it worked", async () => {
    const lines = watchLogs();
    await callTool(token, "list_orders");
    expect(await auditLine(lines, "list_orders")).toEqual({
      event: "audit",
      orgId: user.orgId,
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      actorKind: "user",
      actorId: user.userId,
      app: "https://client.example/oauth/client.json",
      action: "list_orders",
      outcome: "ok",
      durationMs: expect.any(Number),
      errorType: null,
    });
  });

  it("tells the caller's mistake from our outage", async () => {
    const lines = watchLogs();
    await callTool(token, "list_orders", { from: "2026-05-02", to: "2026-05-01" });
    expect(await auditLine(lines, "list_orders")).toMatchObject({ outcome: "error", errorType: "input" });

    // The placement is read on the first connection; the tool's own query is refused.
    databaseDown(1);
    await callTool(token, "get_sales_summary", PERIOD);
    expect(await auditLine(lines, "get_sales_summary")).toMatchObject({ outcome: "error", errorType: "database" });
    // The audit line and the line that says why share the request ID.
    const audit = await auditLine(lines, "get_sales_summary");
    expect(ofEvent(lines, "database_error").map((l) => l.requestId)).toContain(audit.requestId);
  });

  it("names Workers AI, the queue and the Workflow when they are what failed", async () => {
    const lines = watchLogs();
    const down = async () => Promise.reject(new Error("down (simulated)"));
    undo.push(replaceBinding("EMBEDDINGS", undefined), replaceBinding("AI", { run: down }), replaceBinding("ORDER_IMPORTS", { sendBatch: down }), replaceBinding("SALES_REPORT", { create: down }));
    await callTool(token, "find_products", { query: "tea" });
    expect(await auditLine(lines, "find_products")).toMatchObject({ outcome: "error", errorType: "embeddings" });
    await callTool(token, "start_sales_report", { year: 2026 });
    expect(await auditLine(lines, "start_sales_report")).toMatchObject({ outcome: "error", errorType: "workflow" });
    await callConfirmed(token, "bulk_import_orders", { csv: "order_date,customer,product,quantity\n2026-05-01,Beta Stores,Tea 1kg,2" });
    await vi.waitFor(() => expect(ofEvent(lines, "audit").filter((l) => l.action === "bulk_import_orders").at(-1)).toMatchObject({ outcome: "error", errorType: "queue" }), 5000);
    for (const event of ["embedding_failed", "report_start_failed", "queue_send_failed"]) expect(ofEvent(lines, event), event).toHaveLength(1);
  });

  it("a refusal is not an error", async () => {
    const lines = watchLogs();
    await postTool(await tokenFor(user, { scopes: ["sales:read"] }), "clear_draft");
    expect(await auditLine(lines, "clear_draft")).toMatchObject({ outcome: "refused", errorType: null });
  });

  it("a call stopped before its tool ran has a line that says why", async () => {
    const lines = watchLogs();
    databaseDown();
    expect((await postTool(token, "list_orders")).status).toBe(503);
    expect(ofEvent(lines, "request_stopped")).toEqual([expect.objectContaining({ userId: user.userId, action: "list_orders", reason: "database" })]);
  });
});

describe("spans", () => {
  it("a tool call has a span, with its database work inside it", async () => {
    const spans = watchSpans();
    await callTool(token, "get_sales_summary", PERIOD);
    const names = spans.map((s) => s.name);
    for (const name of ["db.find_placement", "tool get_sales_summary", "db.transaction", "db.connect", "db.query"]) expect(names).toContain(name);
    const tool = spans.find((s) => s.name === "tool get_sales_summary")!;
    expect(tool.attributes).toMatchObject({ "tool.name": "get_sales_summary", "tool.outcome": "ok", "org.id": user.orgId, "user.id": user.userId });
    expect(tool.attributes["request.id"]).toBe(spans.find((s) => s.name === "db.transaction")!.attributes["request.id"]);
    const queries = spans.filter((s) => s.name === "db.query").map((s) => s.attributes);
    expect(queries).toContainEqual({ "db.system.name": "postgresql", "db.operation.name": "SELECT", "db.collection.name": expect.any(String), "db.response.returned_rows": expect.any(Number) });
  });

  it("a failed query marks its spans as failed", async () => {
    watchLogs();
    const spans = watchSpans();
    databaseDown(1);
    await callTool(token, "get_sales_summary", PERIOD);
    expect(spans.filter((s) => s.failed).map((s) => s.name)).toEqual(expect.arrayContaining(["db.transaction", "db.connect"]));
    expect(spans.find((s) => s.name === "tool get_sales_summary")!.attributes).toMatchObject({ "tool.outcome": "error", "tool.error_type": "database" });
  });

  it("the queue message says which trace sent it, and the consumer's span points back there", async () => {
    watchLogs();
    const spans = watchSpans();
    const trace = { traceId: "a".repeat(32), spanId: "b".repeat(16) };
    await deliver({ ...message(), trace });
    const consumer = spans.find((s) => s.name === "queue.message")!;
    expect(consumer.links).toEqual([trace.traceId]);
    expect(consumer.attributes).toMatchObject({ "message.kind": "order-import-batch", "message.attempt": 1, "message.dead_letter": false, "org.id": user.orgId, "caused_by.trace_id": trace.traceId });
  });

  it("the trace reference is really put in the messages and the Workflow's params", async () => {
    const active = { spanContext: () => ({ traceId: "c".repeat(32), spanId: "d".repeat(16), traceFlags: 0 }) };
    vi.spyOn(tracing, "getActiveSpan").mockReturnValue(active as unknown as Span);
    const sent: { body: ImportMessage }[] = [];
    let params: unknown;
    undo.push(
      replaceBinding("ORDER_IMPORTS", { sendBatch: async (batch: { body: ImportMessage }[]) => void sent.push(...batch) }),
      replaceBinding("SALES_REPORT", { create: async (options: { params: unknown }) => void (params = options.params) }),
    );
    await callConfirmed(token, "bulk_import_orders", { csv: "order_date,customer,product,quantity\n2026-05-01,Beta Stores,Tea 1kg,2" });
    await callTool(token, "start_sales_report", { year: 2026 });
    const trace = { traceId: "c".repeat(32), spanId: "d".repeat(16) };
    expect(sent.map((m) => m.body.trace)).toEqual([trace]);
    expect(reportParamsSchema.parse(params).trace).toEqual(trace);
  });

  it("says what a query does without its text or values", () => {
    expect(describeSql("SELECT name FROM customers WHERE org_id = $1 AND name = 'Alpha Traders'")).toEqual({
      "db.system.name": "postgresql",
      "db.operation.name": "SELECT",
      "db.collection.name": "customers",
    });
    expect(describeSql("\n  INSERT INTO orders (org_id) VALUES ($1)")).toMatchObject({ "db.operation.name": "INSERT", "db.collection.name": "orders" });
  });
});

const message = (): ImportMessage => ({
  v: 1,
  kind: "order-import-batch",
  envelope: { orgId: user.orgId, userId: user.userId, requestId: crypto.randomUUID() },
  importId: crypto.randomUUID(),
  rows: (parseImportCsv("order_date,customer,product,quantity\n2026-05-01,Beta Stores,Tea 1kg,2") as { rows: ImportMessage["rows"] }).rows,
});

async function deliver(body: unknown): Promise<{ acked: boolean }> {
  const batch = createMessageBatch(IMPORT_QUEUE, [{ id: "m1", timestamp: new Date(), attempts: 1, body }]) as MessageBatch;
  await worker.queue(batch);
  return { acked: (await getQueueResult(batch, createExecutionContext())).explicitAcks.length === 1 };
}

describe("messages from before this version, or with a damaged trace reference, still work", () => {
  it.each([
    ["none", undefined, undefined],
    ["damaged", { traceId: "x", spanId: 7 }, undefined],
    ["text", "abc", undefined],
  ])("%s", (_what, trace, expected) => {
    const body = { ...message(), trace };
    expect(importMessageSchema.parse(body).trace).toBe(expected);
    const params = { v: 1, envelope: body.envelope, runId: crypto.randomUUID(), trace };
    expect(reportParamsSchema.parse(params).trace).toBe(expected);
  });
});

describe("tracing never changes what the server does", () => {
  it("returns the work's result, and runs it once", async () => {
    const work = vi.fn(async () => 42);
    expect(await inSpan("test", {}, work)).toBe(42);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("passes the work's own error on unchanged, and doesn't run it again", async () => {
    const error = new Error("mine");
    const work = vi.fn(async () => Promise.reject(error));
    await expect(inSpan("test", {}, work)).rejects.toBe(error);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it("runs the work once when the tracing API is broken, before or after it started", async () => {
    const work = vi.fn(async () => "done");
    const real = tracing.enterSpan.bind(tracing) as (name: string, callback: (span: Span) => unknown) => unknown;
    // Only our own spans: what the agents package does when its span fails is not ours to test.
    const ours = (name: string) => name === "test" || /^(tool |db\.)/.test(name);
    const spy = vi.spyOn(tracing, "enterSpan").mockImplementation(((name: string, callback: (span: Span) => unknown) => {
      if (!ours(name)) return real(name, callback);
      throw new Error("tracing is down");
    }) as typeof tracing.enterSpan);
    expect(await inSpan("test", { a: 1 }, work)).toBe("done");
    spy.mockImplementation(((name: string, callback: (span: Span) => unknown) => {
      if (!ours(name)) return real(name, callback);
      void callback({} as Span); // every method on this span is missing
      throw new Error("tracing broke later");
    }) as typeof tracing.enterSpan);
    expect(await inSpan("test", { a: 1 }, async (span) => (span.link({ traceId: "a", spanId: "b" }), work()))).toBe("done");
    expect(work).toHaveBeenCalledTimes(2);
    // A whole tool call too.
    expect((await callTool(token, "list_orders")).result?.isError).toBeFalsy();
  });

  it("has no trace to point at when tracing is off", () => {
    vi.spyOn(tracing, "getActiveSpan").mockReturnValue({ spanContext: () => ({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 }) } as unknown as Span);
    expect(currentTrace()).toBeUndefined();
  });
});

describe("nothing private in a log line or a span", () => {
  it("logLine cleans every text field and the error, and keeps a library's short code", () => {
    const lines = watchLogs();
    const error = Object.assign(new Error('connect to postgresql://app:p4ss@db/neon failed: "Ali Khan 0300"'), { code: "57014", detail: "Ali Khan" });
    logLine("error", "test", { reason: "header was Bearer abc.def", n: 1, skipped: undefined }, error);
    expect(JSON.parse(lines[0]!)).toEqual({ event: "test", reason: "header was Bearer [hidden]", n: 1, code: "57014", error: expect.any(String) });
    expect(lines[0]).not.toMatch(/p4ss|Ali Khan|abc\.def/);
  });

  it("reads, writes, searches, imports and failures leave no argument, name, email or token behind", async () => {
    const lines = watchLogs();
    const spans = watchSpans();
    await callTool(token, "list_orders", { customer: "Alpha Traders" });
    await callTool(token, "find_products", { query: "zebra-coloured kettle" });
    await callTool(token, "create_order", { customer: "Nobody By This Name", items: [{ product: "Tea 1kg", quantity: 1 }] });
    await callConfirmed(token, "invite_member", { email: "someone.private@example.com", role: "member" });
    await callConfirmed(token, "bulk_import_orders", { csv: "order_date,customer,product,quantity\n2026-05-01,Private Customer Ltd,Tea 1kg,2" });
    await auditLine(lines, "bulk_import_orders");
    databaseDown(1);
    await callTool(token, "get_sales_summary", PERIOD);
    expect(spans.length).toBeGreaterThan(15);
    expect(lines.length).toBeGreaterThan(5);
    // Cloudflare's own D1 spans are here too: they hold the SQL text, so it must have "?" where the values go.
    expect(spans.some((s) => s.name.startsWith("d1_"))).toBe(true);
    const everything = lines.join("\n") + JSON.stringify(spans);
    for (const secret of ["Alpha Traders", "zebra", "Nobody By This Name", "someone.private", "Private Customer", "Observability company", "Tea 1kg", user.email, token, "stockroom_connector", String(env.CONFIRMATION_KEY)]) {
      expect(everything).not.toContain(secret);
    }
  });
});

describe("the rules hold in every file", () => {
  const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
  const others = (allowed: string) => Object.entries(sources).filter(([file]) => file !== allowed);
  const doc = Object.values(import.meta.glob("../OBSERVABILITY.md", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0] ?? "";

  it("only src/trace.ts touches the tracing API", () => {
    for (const [file, text] of others("../src/trace.ts")) expect(text, file).not.toMatch(/\btracing\b/);
  });

  it("an outage is never recorded as the caller's mistake", () => {
    const OUTAGE = /did not respond|did not accept|could not be (sent|started|checked|cleared)/;
    for (const [file, text] of others("../src/tools/errors.ts")) {
      for (const call of text.match(/\btoolError\([\s\S]*?\);/g) ?? []) expect(call, file).not.toMatch(OUTAGE);
    }
  });

  it("OBSERVABILITY.md explains every event, span, outcome and error type", () => {
    const all = Object.values(sources).join("\n");
    const events = [...all.matchAll(/logLine\(\s*[^,]+?,\s*"([a-z_]+)"/g)].map((m) => m[1]!);
    const spans = [...all.matchAll(/inSpan\(\s*"([a-z_.]+)"/g)].map((m) => m[1]!);
    expect(new Set(events).size).toBeGreaterThan(20);
    expect(new Set(spans).size).toBeGreaterThan(8);
    for (const word of new Set([...events, ...spans, ...OUTCOMES, ...ERROR_TYPES])) expect(doc, word).toContain(`\`${word}\``);
  });

  it("logs and traces are on, and addresses lose what follows the question mark", () => {
    const config = Object.values(import.meta.glob("../cloudflare.config.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>)[0]!;
    expect(config).toMatch(/redactQueryString: true/);
    expect(config).toMatch(/logs: \{ enabled: true/);
    expect(config).toMatch(/traces: \{ enabled: true/);
  });
});
