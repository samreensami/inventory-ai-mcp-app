import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import { parseImportCsv } from "../src/imports/csv";
import { IMPORT_DLQ, IMPORT_QUEUE, type ImportMessage, MAX_ROWS } from "../src/imports/message";
import { importMessages } from "../src/imports/queue";
import { recordImport } from "../src/imports/store";
import worker from "../src/index";
import { type TestUser, addMember, callTool, createUser, postMcp, removeMember, tokenFor, expectMissingScope, postTool, callConfirmed } from "./helpers";
import { type TestDb, ownerSql } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// Step 12: bulk_import_orders, the queue consumers and get_import_status.
//
// Most tests call the Worker's queue() handler directly with a batch built by
// cloudflare:test, so they control exactly which message runs when (a
// removal between two batches, a message delivered twice). One test goes
// end to end: the tool sends to the local queue, which delivers to queue().

const DEDICATED = "HYPERDRIVE_TENANT_NORTHWIND";

/** A CSV row the fixture company can import: an existing customer and product. */
const good = (n: number) => `2026-05-${String((n % 28) + 1).padStart(2, "0")},Beta Stores,Tea 1kg,${n + 1}`;
const header = "order_date,customer,product,quantity";

let counter = 0;

/** Records an import as the tool would, and builds its messages, WITHOUT sending them. */
async function startImport(user: TestUser, rows: string[], orgId = user.orgId, databaseBinding = user.databaseBinding) {
  const parsed = parseImportCsv([header, ...rows].join("\n"));
  if (!parsed.ok) throw new Error(parsed.error);
  const importId = crypto.randomUUID();
  const envelope = { orgId, userId: user.userId, requestId: crypto.randomUUID() };
  const messages = importMessages(envelope, importId, parsed.rows);
  await forTenant({ orgId, databaseBinding }, (db) =>
    recordImport(db, { importId, startedBy: user.userId, totalRows: parsed.rows.length, batches: messages.length }),
  );
  return { importId, messages };
}

/** Runs queue() on these messages, as one delivery, and returns which were acked and retried. */
async function deliver(messages: ImportMessage[], queue = IMPORT_QUEUE, attempts = 1) {
  const batch = createMessageBatch<ImportMessage>(
    queue,
    messages.map((body) => ({ id: `msg-${counter++}`, timestamp: new Date(), attempts, body })),
  );
  const ctx = createExecutionContext();
  // Our queue() reads only the batch.
  await worker.queue(batch as MessageBatch);
  const result = await getQueueResult(batch as MessageBatch, ctx);
  return { ids: batch.messages.map((m) => m.id), ...result };
}

async function importRow(orgId: string, importId: string, db: TestDb = "shared") {
  const [imp] = await ownerSql<{ status: string; stopped_reason: string | null; total_rows: number }>(
    `SELECT status, stopped_reason, total_rows FROM imports WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
    db,
  );
  const rows = await ownerSql<{ row_no: number; status: string; error: string | null; order_id: string | null }>(
    `SELECT row_no, status, error, order_id::text AS order_id FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row_no`,
    [orgId, importId],
    db,
  );
  return { imp, rows };
}

async function orderCount(orgId: string, db: TestDb = "shared"): Promise<number> {
  const [row] = await ownerSql<{ n: number }>(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [orgId], db);
  return row!.n;
}

describe("the CSV check (before anything is queued)", () => {
  it("numbers data rows from 1, reads quoted commas and quotes, and ignores trailing blank lines", () => {
    const parsed = parseImportCsv(`${header}\r\n2026-05-01,"Smith, Jones ""Ltd""",Tea 1kg,2\r\n\r\n`);
    expect(parsed).toEqual({ ok: true, rows: [{ row: 1, fields: ["2026-05-01", 'Smith, Jones "Ltd"', "Tea 1kg", "2"] }] });
  });

  it("refuses a wrong header, an empty file, an unclosed quote and too many rows", () => {
    expect(parseImportCsv("date,customer,product,qty\n2026-05-01,A,B,1")).toMatchObject({ ok: false, error: expect.stringContaining(header) });
    expect(parseImportCsv(header)).toMatchObject({ ok: false, error: expect.stringContaining("no rows") });
    expect(parseImportCsv(`${header}\n2026-05-01,"A,B,1`)).toMatchObject({ ok: false, error: expect.stringContaining("quoted") });
    const many = [header, ...Array.from({ length: MAX_ROWS + 1 }, (_, i) => `2026-05-01,A,B,${i}`)].join("\n");
    expect(parseImportCsv(many)).toMatchObject({ ok: false, error: expect.stringContaining(String(MAX_ROWS)) });
  });
});

describe("bulk_import_orders", () => {
  let user: TestUser;
  let token: string;

  beforeAll(async () => {
    user = await createUser("Import tool company");
    await seedFixture(user.orgId);
    token = await tokenFor(user);
  });

  it("is a write that adds data: not read-only, not destructive, not idempotent", async () => {
    const body = (await (await postMcp(token, "tools/list")).json()) as { result: { tools: { name: string; annotations: unknown }[] } };
    const tool = body.result.tools.find((t) => t.name === "bulk_import_orders");
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    const status = body.result.tools.find((t) => t.name === "get_import_status");
    expect(status?.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });
  });

  it("refuses a bad header with a clear error and records nothing", async () => {
    const before = await ownerSql(`SELECT count(*)::int AS n FROM imports WHERE org_id = $1`, [user.orgId]);
    const body = await callConfirmed(token, "bulk_import_orders", { csv: "date,who,what,how many\n2026-05-01,A,B,1" });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("Nothing was imported");
    expect(await ownerSql(`SELECT count(*)::int AS n FROM imports WHERE org_id = $1`, [user.orgId])).toEqual(before);
  });

  it("needs the sales:write scope", async () => {
    const readOnly = await tokenFor(user, { scopes: ["sales:read"] });
    await expectMissingScope(await postTool(readOnly, "bulk_import_orders", { csv: `${header}\n${good(1)}` }), "sales:write");
  });

  it("answers at once with an import ID, records the import and splits 120 rows into 3 batches", async () => {
    const csv = [header, ...Array.from({ length: 120 }, (_, i) => good(i))].join("\n");
    const body = await callConfirmed(token, "bulk_import_orders", { csv });
    expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
    const out = body.result?.structuredContent as { import_id: string; rows_queued: number; batches: number; status: string };
    expect(out).toMatchObject({ rows_queued: 120, batches: 3, status: "running" });
    const [imp] = await ownerSql(`SELECT started_by, total_rows, batches FROM imports WHERE org_id = $1 AND import_id = $2`, [user.orgId, out.import_id]);
    expect(imp).toEqual({ started_by: user.userId, total_rows: 120, batches: 3 });
  });

  it("end to end: the local queue delivers the batch, and get_import_status reports imported and failed rows", { timeout: 60_000 }, async () => {
    const csv = [header, good(1), "2026-05-02,Nobody Ltd,Tea 1kg,1", good(2), "2026-13-40,Beta Stores,Tea 1kg,1", good(3)].join("\n");
    const started = await callConfirmed(token, "bulk_import_orders", { csv });
    const importId = (started.result?.structuredContent as { import_id: string }).import_id;

    let detail: { status: string; imported: number; failed: number; finished: boolean; failed_rows: { row: number; reason: string }[] } | undefined;
    for (let i = 0; i < 50; i++) {
      const body = await callTool(token, "get_import_status", { import_id: importId });
      detail = (body.result?.structuredContent as { import: typeof detail }).import;
      if (detail?.finished) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(detail).toMatchObject({ status: "finished", imported: 3, failed: 2, finished: true });
    expect(detail?.failed_rows.map((f) => f.row)).toEqual([2, 4]);
    expect(detail?.failed_rows[0]?.reason).toContain('No customer named "Nobody Ltd"');
    expect(detail?.failed_rows[1]?.reason).toContain("order_date");
  });
});

describe("the queue consumer", () => {
  let user: TestUser;

  beforeAll(async () => {
    user = await createUser("Import consumer company");
    await seedFixture(user.orgId);
  });

  it("imports valid rows, records failed rows with reasons, acks each message and finishes the import", async () => {
    const { importId, messages } = await startImport(user, [good(1), "2026-05-01,Beta Stores,No Such Product,1", "2026-05-01,Beta Stores,Tea 1kg,0"]);
    const before = await orderCount(user.orgId);
    const result = await deliver(messages);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(result.retryMessages).toEqual([]);
    expect(await orderCount(user.orgId)).toBe(before + 1);
    const { imp, rows } = await importRow(user.orgId, importId);
    expect(imp?.status).toBe("finished");
    expect(rows.map((r) => [r.row_no, r.status])).toEqual([[1, "imported"], [2, "failed"], [3, "failed"]]);
    expect(rows[1]?.error).toContain('No product named "No Such Product"');
    expect(rows[2]?.error).toContain("quantity");
  });

  it("is idempotent: the same message delivered twice creates each order once", async () => {
    const { importId, messages } = await startImport(user, [good(4), good(5)]);
    const before = await orderCount(user.orgId);
    await deliver(messages);
    const again = await deliver(messages);
    expect(again.explicitAcks).toEqual(again.ids);
    expect(await orderCount(user.orgId)).toBe(before + 2);
    const { rows } = await importRow(user.orgId, importId);
    expect(rows.map((r) => r.status)).toEqual(["imported", "imported"]);
  });

  it("drops a malformed message instead of retrying it forever", async () => {
    const result = await deliver([{ not: "an import" } as unknown as ImportMessage]);
    expect(result.explicitAcks).toEqual(result.ids);
  });

  it("the dead-letter consumer marks a dead batch's rows failed, so the import still finishes", async () => {
    const { importId, messages } = await startImport(user, [good(6), good(7)]);
    const before = await orderCount(user.orgId);
    const result = await deliver(messages, IMPORT_DLQ);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(await orderCount(user.orgId)).toBe(before);
    const { imp, rows } = await importRow(user.orgId, importId);
    expect(imp?.status).toBe("finished");
    expect(rows.every((r) => r.status === "failed" && r.error?.includes("could not process"))).toBe(true);
  });
});

describe("authority at run time", () => {
  it("a user removed mid-import: the remaining batches are refused, not written, and the import says why", { timeout: 30_000 }, async () => {
    const owner = await createUser("Removal company owner");
    await seedFixture(owner.orgId);
    const importer = await createUser("Removed importer");
    await addMember(importer, owner.orgId, "member");

    const rows = Array.from({ length: 60 }, (_, i) => good(i)); // 2 batches: 50 + 10
    const { importId, messages } = await startImport(importer, rows, owner.orgId, "HYPERDRIVE");
    expect(messages).toHaveLength(2);
    const before = await orderCount(owner.orgId);

    await deliver([messages[0]!]);
    expect(await orderCount(owner.orgId)).toBe(before + 50);

    await removeMember(importer, owner.orgId);
    const second = await deliver([messages[1]!]);

    expect(second.explicitAcks).toEqual(second.ids);
    expect(await orderCount(owner.orgId)).toBe(before + 50);
    const { imp, rows: recorded } = await importRow(owner.orgId, importId);
    expect(imp?.status).toBe("stopped");
    expect(imp?.stopped_reason).toContain("membership revoked");
    expect(recorded.filter((r) => r.status === "imported")).toHaveLength(50);
    const refused = recorded.filter((r) => r.status === "failed");
    expect(refused.map((r) => r.row_no)).toEqual(Array.from({ length: 10 }, (_, i) => 51 + i));
    expect(refused.every((r) => r.error?.includes("import was stopped"))).toBe(true);

    // A late redelivery of the first batch changes nothing either.
    await deliver([messages[0]!]);
    expect(await orderCount(owner.orgId)).toBe(before + 50);
  });

  it("a user demoted from admin to member mid-import: the role is re-read, and members may still import", { timeout: 30_000 }, async () => {
    const owner = await createUser("Demotion company owner");
    await seedFixture(owner.orgId);
    const importer = await createUser("Demoted importer");
    await addMember(importer, owner.orgId, "admin");
    const { importId, messages } = await startImport(importer, Array.from({ length: 55 }, (_, i) => good(i)), owner.orgId, "HYPERDRIVE");

    await deliver([messages[0]!]);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(importer.userId, owner.orgId)
      .run();
    await deliver([messages[1]!]);

    const { imp, rows } = await importRow(owner.orgId, importId);
    expect(imp?.status).toBe("finished");
    expect(rows.filter((r) => r.status === "imported")).toHaveLength(55);
  });
});

describe("tenant isolation", () => {
  let a: TestUser;
  let b: TestUser;

  beforeAll(async () => {
    a = await createUser("Import isolation A");
    b = await createUser("Import isolation B");
    await seedFixture(a.orgId);
    await seedFixture(b.orgId);
  });

  it("a message whose envelope names another company can't write into the import's company", async () => {
    const { importId, messages } = await startImport(a, [good(1)]);
    // B's envelope (a real member of B) pointing at A's import.
    const forged = messages.map((m) => ({ ...m, envelope: { ...m.envelope, orgId: b.orgId, userId: b.userId } }));
    const beforeA = await orderCount(a.orgId);
    const beforeB = await orderCount(b.orgId);
    const result = await deliver(forged);
    expect(result.explicitAcks).toEqual(result.ids);
    expect(await orderCount(a.orgId)).toBe(beforeA);
    expect(await orderCount(b.orgId)).toBe(beforeB);
    expect((await importRow(a.orgId, importId)).rows).toEqual([]);
  });

  it("get_import_status shows only the caller's own imports: another company gets the same 'not found' as a made-up ID", async () => {
    const { importId } = await startImport(a, [good(2)]);
    const tokenB = await tokenFor(b);
    const foreign = await callTool(tokenB, "get_import_status", { import_id: importId });
    const madeUp = await callTool(tokenB, "get_import_status", { import_id: crypto.randomUUID() });
    expect(foreign.result?.isError).toBe(true);
    expect(foreign.result?.content?.[0]?.text?.replace(importId, "ID")).toBe(madeUp.result?.content?.[0]?.text?.replace(/[0-9a-f-]{36}/, "ID"));
    const list = await callTool(tokenB, "get_import_status", {});
    expect(JSON.stringify(list.result?.structuredContent)).not.toContain(importId);
  });

  it("another member of the same company doesn't see the import either", async () => {
    const { importId } = await startImport(a, [good(3)]);
    const colleague = await createUser("Import colleague");
    await addMember(colleague, a.orgId, "member");
    const body = await callTool(await tokenFor(colleague, { orgId: a.orgId }), "get_import_status", { import_id: importId });
    expect(body.result?.isError).toBe(true);
  });

  it("an enterprise company's import is written to its own database, never the shared one", async () => {
    const ent = await createUser("Import enterprise");
    await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [ent.orgId, DEDICATED]);
    await seedFixture(ent.orgId, "northwind");
    const { importId, messages } = await startImport(ent, [good(1)], ent.orgId, DEDICATED);
    await deliver(messages);
    expect((await importRow(ent.orgId, importId, "northwind")).imp?.status).toBe("finished");
    expect(await orderCount(ent.orgId, "northwind")).toBe(5);
    expect(await ownerSql(`SELECT 1 FROM imports WHERE org_id = $1`, [ent.orgId])).toEqual([]);
    expect(await orderCount(ent.orgId)).toBe(0);
  });
});
