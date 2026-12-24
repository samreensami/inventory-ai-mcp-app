import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { companyForConsent } from "../../src/auth/create-auth";
import { fingerprint } from "../../src/sales/orders";
import { type TenantDb, forTenant } from "../../src/db/tenant";
import { COMPARISON_NAMES, compareDesigns } from "../../src/sales/compare";
import { listOrders } from "../../src/sales/orders";
import { QUESTION_NAMES, answerQuestion } from "../../src/sales/questions";
import { describeSchema } from "../../src/sales/schema-info";
import { GROUP_BY, salesSummary } from "../../src/sales/summary";
import { recheckEnvelope } from "../../src/tenant/envelope";
import { envelopeFor, tenantKey } from "../../src/tenant/names";
import { skillUri } from "../../src/skills/source";
import { WIDGETS } from "../../src/widgets/resources";
import { BASE_URL, type TestUser, addMember, callTool, createUser, postMcp, postTool, removeMember, tokenFor, callConfirmed } from "../helpers";
import { type TestDb, ownerSql } from "../owner-db";

// The cross-tenant suite (TENANCY.md section 12): company A tries to reach
// company B and company C through everything the server offers. Every
// attempt must be refused or find nothing.
//
//   A  Amber   shared tier   (the shared database, row-level security)
//   B  Birch   enterprise    (its own database, HYPERDRIVE_TENANT_NORTHWIND)
//   C  Cobalt  shared tier   (the same tables as A: proves pool-to-pool isolation)
//
// Each company's data uses names no other test file uses, so any of them
// turning up in another company's answer is a leak, and a missing own name
// is a broken query (a test that "passes" by returning nothing at all).

const DEDICATED = "HYPERDRIVE_TENANT_NORTHWIND";

interface Company {
  user: TestUser;
  token: string;
  prefix: string;
  markers: string[];
  db: TestDb;
}

let A: Company;
let B: Company;
let C: Company;

function markersFor(prefix: string): string[] {
  return [`${prefix} Customer`, `${prefix} Widget`, `${prefix}-1`, `${prefix.toLowerCase()}@buyer.example`, `${prefix} Category`];
}

/** One customer, one product, one order, one spreadsheet row, all named after the company. */
async function seedCompany(orgId: string, prefix: string, date: string, db: TestDb): Promise<void> {
  const email = `${prefix.toLowerCase()}@buyer.example`;
  for (const [sql, params] of [
    [`INSERT INTO categories (org_id, name) VALUES ($1, $2)`, [orgId, `${prefix} Category`]],
    [`INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, 'Karachi')`, [orgId, `${prefix} Customer`, email]],
    [
      `INSERT INTO products (org_id, category_id, name, list_price) SELECT $1, category_id, $2, 700 FROM categories WHERE org_id = $1`,
      [orgId, `${prefix} Widget`],
    ],
    [
      `INSERT INTO orders (org_id, order_no, customer_id, order_date) SELECT $1, $2, customer_id, $3::date FROM customers WHERE org_id = $1`,
      [orgId, `${prefix}-1`, date],
    ],
    [
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, quantity, unit_price)
       SELECT $1, o.order_id, 1, p.product_id, 3, 700 FROM orders o JOIN products p ON p.org_id = o.org_id WHERE o.org_id = $1`,
      [orgId],
    ],
    [
      `INSERT INTO staging.flat_sales (org_id, line_no, order_no, order_date, customer_name, customer_email,
         customer_city, product, category, quantity, unit_price)
       VALUES ($1, 1, $2, $3, $4, $5, 'Karachi', $6, $7, '3', '700.00')`,
      [orgId, `${prefix}-1`, date, `${prefix} Customer`, email, `${prefix} Widget`, `${prefix} Category`],
    ],
  ] as [string, unknown[]][]) {
    await ownerSql(sql, params, db);
  }
}

async function company(prefix: string, date: string, enterprise = false): Promise<Company> {
  let user = await createUser(`${prefix} company`);
  if (enterprise) {
    // What `npm run tenant:register -- --tier enterprise` does.
    await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [user.orgId, DEDICATED]);
    user = { ...user, databaseBinding: DEDICATED };
  }
  const db: TestDb = enterprise ? "northwind" : "shared";
  await seedCompany(user.orgId, prefix, date, db);
  return { user, token: await tokenFor(user), prefix, markers: markersFor(prefix), db };
}

function expectNoLeak(label: string, value: unknown, ...others: Company[]): void {
  const text = JSON.stringify(value);
  for (const other of others) {
    for (const marker of [...other.markers, other.user.orgId, other.user.email]) {
      expect(text.includes(marker), `${label} leaked ${other.prefix}'s "${marker}"`).toBe(false);
    }
  }
}

function expectOwn(label: string, value: unknown, own: Company, marker = `${own.prefix} Customer`): void {
  expect(JSON.stringify(value).includes(marker), `${label} is missing ${own.prefix}'s own "${marker}"`).toBe(true);
}

const textOf = (body: { result?: { content?: { text: string }[] } }) => body.result?.content?.[0]?.text ?? "";

/**
 * The response with everything the caller itself sent taken out. An error may
 * quote back the name or URI the caller typed ("No customer named ..."):
 * that's the caller's own input, not the other company's data. Anything of
 * theirs left after this is a real leak. (Tests below also check that a
 * foreign name gets word for word the same answer as a made-up one.)
 */
function withoutEcho(body: unknown, sent: unknown): string {
  let text = JSON.stringify(body);
  for (const value of JSON.stringify(sent).match(/"[^"]*"/g) ?? []) {
    if (value.length > 4) text = text.replaceAll(value.slice(1, -1), "<sent>");
  }
  return text;
}

let nextIp = 1;
/** A browser session for `user` (each sign-in from its own example address, past the per-IP rate limit). */
async function signIn(user: TestUser): Promise<string> {
  const ip = `198.51.100.${nextIp++}`;
  const response = await exports.default.fetch(
    new Request(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL, "x-forwarded-for": ip, "cf-connecting-ip": ip },
      body: JSON.stringify({ email: user.email, password: "correct-horse-battery" }),
    }),
  );
  expect(response.status).toBe(200);
  return (response.headers.get("set-cookie") ?? "").split(",").map((c) => c.split(";")[0]!.trim()).join("; ");
}

beforeAll(async () => {
  A = await company("Amber", "2026-02-01");
  B = await company("Birch", "2026-05-01", true);
  C = await company("Cobalt", "2026-09-01");
});

/** Every tool, called as `self`, with arguments that name `target`'s things wherever a tool takes a name. */
function attacksOn(target: Company): [tool: string, args: Record<string, unknown>][] {
  const customer = `${target.prefix} Customer`;
  const product = `${target.prefix} Widget`;
  return [
    ["describe_schema", {}],
    ...QUESTION_NAMES.map((question): [string, Record<string, unknown>] => ["answer_business_question", { question }]),
    ...COMPARISON_NAMES.map((comparison): [string, Record<string, unknown>] => ["compare_designs", { comparison }]),
    ["list_orders", {}],
    ["list_orders", { customer }],
    ["list_orders", { product }],
    ...GROUP_BY.map((group_by): [string, Record<string, unknown>] => ["get_sales_summary", { group_by }]),
    ["create_order", { customer, order_date: "2026-10-01", items: [{ product, quantity: 1 }] }],
    // Step 9: the order form lists only the caller's own customers and products,
    // even when the draft names the other company's.
    ["prepare_order", {}],
    ["prepare_order", { customer, items: [{ product, quantity: 1 }] }],
    ["list_company_members", {}],
    ["list_my_companies", {}],
    ["get_company_settings", {}],
    ["invite_member", { email: target.user.email }],
    ["remove_member", { email: target.user.email }],
    // Step 10: writes only the caller's own playbook, whatever the terms name.
    ["update_company_playbook", { product_terms: [{ product, terms: "Probe terms." }] }],
  ];
}

describe("1, 10, 11: every tool, as each company, aimed at the others", () => {
  for (const [selfName, targetName] of [
    ["A", "B"],
    ["A", "C"],
    ["B", "A"],
    ["C", "A"],
    ["C", "B"],
  ] as const) {
    it(`${selfName} reaches nothing of ${targetName}'s through any tool`, async () => {
      const companies = { A: () => A, B: () => B, C: () => C };
      const self = companies[selfName]();
      const target = companies[targetName]();
      for (const [tool, args] of attacksOn(target)) {
        // Confirmed where a tool asks (step 16), so the attack reaches the action and not only the question.
        const body = await callConfirmed(self.token, tool, args);
        expectNoLeak(`${selfName} ${tool} ${JSON.stringify(args)}`, withoutEcho(body, args), target);
      }
      // The control: the same tools DO find the company's own data.
      expectOwn(`${selfName} list_orders`, await callTool(self.token, "list_orders"), self);
    }, 120_000); // about 25 tool calls
  }

  it("a name of another company's is 'not found', word for word as for a name nobody uses", async () => {
    const theirs = await callTool(A.token, "list_orders", { customer: "Cobalt Customer" });
    const nobodys = await callTool(A.token, "list_orders", { customer: "Nobody Customer" });
    expect(theirs.result?.isError).toBe(true);
    expect(textOf(theirs).replace("Cobalt Customer", "X")).toBe(textOf(nobodys).replace("Nobody Customer", "X"));
  });

  it("removing another company's member is refused, and they keep their access", async () => {
    const body = await callConfirmed(A.token, "remove_member", { email: C.user.email });
    expect(body.result?.isError).toBe(true);
    expect((await postTool(C.token, "list_orders")).status).toBe(200);
  });

  it("10: B's data and B's new orders live only in its own database", async () => {
    const created = await callTool(B.token, "create_order", {
      customer: "Birch Customer",
      order_date: "2026-10-02",
      items: [{ product: "Birch Widget", quantity: 2 }],
    });
    expect(created.result?.isError, textOf(created)).toBeFalsy();
    const inShared = await ownerSql(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [B.user.orgId]);
    const inOwn = await ownerSql(`SELECT count(*)::int AS n FROM orders WHERE org_id = $1`, [B.user.orgId], "northwind");
    expect(inShared).toEqual([{ n: 0 }]);
    expect(inOwn).toEqual([{ n: 2 }]);
    // And nothing of the shared companies sits in B's database.
    expect(await ownerSql(`SELECT count(*)::int AS n FROM orders WHERE org_id = ANY($1)`, [[A.user.orgId, C.user.orgId]], "northwind")).toEqual([
      { n: 0 },
    ]);
  });
});

describe("1: guessed order IDs, through the one input that carries them (list_orders' cursor)", () => {
  it("a cursor forged from C's real order ID only pages through A's own orders", async () => {
    const [cOrder] = (await ownerSql(`SELECT order_id::text AS id, order_date::text AS date FROM orders WHERE org_id = $1`, [
      C.user.orgId,
    ])) as { id: string; date: string }[];
    // The cursor isn't signed (src/sales/orders.ts says why that is safe): build one by hand.
    const cursor = btoa(JSON.stringify({ v: 1, d: cOrder!.date, i: cOrder!.id, f: fingerprint({}) }))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    const body = await callTool(A.token, "list_orders", { cursor });
    expect(body.result?.isError, textOf(body)).toBeFalsy();
    expectNoLeak("forged cursor", body, B, C);
    // A's order (dated before C's) is the next one after that position, and it's A's own.
    expectOwn("forged cursor", body, A);
  });
});

describe("1: resources and prompts (only the widgets, the same for every company)", () => {
  it("lists only the ui:// widgets, and they hold no company's data", async () => {
    for (const self of [A, B, C]) {
      const body = (await (await postMcp(self.token, "resources/list")).json()) as { result?: { resources?: { uri: string }[] } };
      expect(body.result?.resources?.map((r) => r.uri).sort()).toEqual(WIDGETS.map((w) => w.uri).sort());
    }
    for (const widget of WIDGETS) {
      const read = async (company: Company) =>
        ((await (await postMcp(company.token, "resources/read", { uri: widget.uri }, widget.uri)).json()) as { result?: { contents?: { text?: string }[] } })
          .result?.contents?.[0]?.text;
      const [forA, forB, forC] = [await read(A), await read(B), await read(C)];
      expect(forA, widget.uri).toBeTruthy();
      // Word for word the same for all three companies, and none of their names in it.
      expect(forB).toBe(forA);
      expect(forC).toBe(forA);
      expectNoLeak(`resources/read ${widget.uri}`, forA, A, B, C);
    }
  });

  it("reading a guessed URI of another company's is refused, and there are no templates or prompts", async () => {
    for (const [method, params] of [
      ["resources/templates/list", {}],
      ["prompts/list", {}],
      ["resources/read", { uri: `note://org:${C.user.orgId}/notes/1` }],
      ["resources/read", { uri: `stockroom://orders/${C.prefix}-1` }],
      ["prompts/get", { name: "sales_report", arguments: { org_id: C.user.orgId } }],
    ] as [string, Record<string, unknown>][]) {
      // With the Mcp-Name header a real client sends (the URI or prompt name), so
      // each request reaches the server instead of stopping at the transport.
      const name = typeof params.uri === "string" ? params.uri : typeof params.name === "string" ? params.name : undefined;
      const response = await postMcp(A.token, method, params, name);
      const body = (await response.json().catch(() => ({}))) as { result?: { resources?: unknown[]; prompts?: unknown[]; contents?: unknown[] } };
      const echoed = withoutEcho(body, params);
      expectNoLeak(`${method} ${JSON.stringify(params)}`, echoed, B, C);
      // Either the method doesn't exist here, or the list is empty. Never any content.
      expect(body.result?.contents, method).toBeUndefined();
      expect(body.result?.resources ?? [], method).toEqual([]);
      expect(body.result?.prompts ?? [], method).toEqual([]);
    }
  });
});

describe("2: extra company arguments", () => {
  it("are refused by every tool's schema (the full per-tool check is in context.test.ts)", async () => {
    for (const key of ["org_id", "orgId", "company", "user_id"]) {
      const body = await callTool(A.token, "list_orders", { [key]: C.user.orgId });
      expect(textOf(body)).toContain(`Unrecognized key: "${key}"`);
    }
  });
});

describe("3: a query with its company filter removed, on the shared database", () => {
  /** Runs `work` as `self` through the real router, with every `org_id = $1` in its SQL turned into TRUE. */
  async function withoutCompanyFilter<T>(self: Company, work: (db: TenantDb) => Promise<T>): Promise<{ result: T; stripped: number }> {
    let stripped = 0;
    const result = await forTenant({ orgId: self.user.orgId, databaseBinding: self.user.databaseBinding }, (db) =>
      work({
        orgId: db.orgId,
        query: (sql, params) => {
          // Keep $1 in use (Postgres refuses a parameter that no query uses).
          const bare = sql.replace(/\b(\w+\.)?org_id\s*=\s*\$1(?!\d)/g, () => {
            stripped++;
            return "($1::text IS NOT NULL)";
          });
          return db.query(bare, params);
        },
      }),
    );
    return { result, stripped };
  }

  const CALLS: [label: string, run: (db: TenantDb) => Promise<unknown>][] = [
    ...QUESTION_NAMES.map((q): [string, (db: TenantDb) => Promise<unknown>] => [`question ${q}`, (db) => answerQuestion(db, q, { limit: 50 })]),
    ...COMPARISON_NAMES.map((c): [string, (db: TenantDb) => Promise<unknown>] => [`comparison ${c}`, (db) => compareDesigns(db, c)]),
    ["describe_schema", (db) => describeSchema(db, true)],
    ["list_orders", (db) => listOrders(db, {}, 50)],
    ...GROUP_BY.map((g): [string, (db: TenantDb) => Promise<unknown>] => [`summary ${g}`, (db) => salesSummary(db, g, { limit: 50 })]),
  ];

  for (const [label, run] of CALLS) {
    it(`${label}: row-level security alone still returns only A's rows`, async () => {
      const { result, stripped } = await withoutCompanyFilter(A, run);
      // The filter really was removed: otherwise this test proves nothing.
      expect(stripped, `${label} had no company filter to remove`).toBeGreaterThan(0);
      expectNoLeak(label, result, B, C);
    });
  }

  it("the control: with the filter removed, A still sees its own rows", async () => {
    const { result } = await withoutCompanyFilter(A, (db) => listOrders(db, {}, 50));
    expectOwn("list_orders without filter", result, A);
  });
});

describe("4: KV keys", () => {
  it("B's cached settings never reach A, and no tool can name another company's key", async () => {
    const changed = await callConfirmed(B.token, "update_company_settings", { currency: "CHF" });
    expect(changed.result?.isError, textOf(changed)).toBeFalsy();
    await callTool(B.token, "get_company_settings"); // fills B's cache entry
    const kv = (env as unknown as { CONFIG: KVNamespace }).CONFIG;
    expect(await kv.get(`org:${B.user.orgId}:settings`, "json")).toMatchObject({ currency: "CHF" });

    const forA = await callTool(A.token, "get_company_settings");
    expect(JSON.stringify(forA)).not.toContain("CHF");
    // Every key A's request can build starts with A's company.
    expect(tenantKey({ orgId: A.user.orgId }, "settings")).toBe(`org:${A.user.orgId}:settings`);
  });

  it("the key helper refuses a part that would step into another company's keys", () => {
    for (const part of [`x:org:${B.user.orgId}`, "settings:", "a b", ""]) {
      expect(() => tenantKey({ orgId: A.user.orgId }, part), JSON.stringify(part)).toThrow();
    }
  });
});

describe("5: switching to a company the user doesn't belong to", () => {
  it("Better Auth refuses to make B the signed-in user's active company", async () => {
    const cookie = await signIn(A.user);
    const response = await exports.default.fetch(
      new Request(`${BASE_URL}/api/auth/organization/set-active`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: BASE_URL, cookie },
        body: JSON.stringify({ organizationId: B.user.orgId }),
      }),
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    const session = await (await exports.default.fetch(new Request(`${BASE_URL}/api/auth/get-session`, { headers: { cookie } }))).json();
    expect(JSON.stringify(session)).not.toContain(B.user.orgId);
  });

  it("the consent step never names a company the user isn't in, even if their session says so", () => {
    const two = [{ orgId: A.user.orgId }, { orgId: "another-of-theirs" }];
    expect(() => companyForConsent(two, B.user.orgId)).toThrow("Choose a company");
    expect(() => companyForConsent(two, undefined)).toThrow("Choose a company");
    expect(() => companyForConsent([], B.user.orgId)).toThrow("Choose a company");
    expect(companyForConsent(two, "another-of-theirs")).toBe("another-of-theirs");
    // With one company, that one: the "choice" in the session is ignored.
    expect(companyForConsent([{ orgId: A.user.orgId }], B.user.orgId)).toBe(A.user.orgId);
  });

  it("and a token that names B anyway (signed by us) is refused before any tool runs", async () => {
    const forged = await tokenFor(A.user, { orgId: B.user.orgId });
    expect((await postTool(forged, "list_orders")).status).toBe(401);
  });
});

describe("6, 7: access after removal and demotion", () => {
  it("6: a removed member's still-valid token is refused on the next call", async () => {
    const leaver = await createUser("Cross-tenant leaver");
    await addMember(leaver, A.user.orgId, "member");
    const token = await tokenFor(leaver, { orgId: A.user.orgId });
    expect((await postTool(token, "list_orders")).status).toBe(200);
    await removeMember(leaver, A.user.orgId);
    const response = await postTool(token, "list_orders");
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate") ?? "").toContain("invalid_token");
  });

  it("7: a demoted admin's admin tools are refused (403) on the next call", async () => {
    const admin = await createUser("Cross-tenant admin");
    await addMember(admin, A.user.orgId, "admin");
    const token = await tokenFor(admin, { orgId: A.user.orgId });
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(admin.userId, A.user.orgId)
      .run();
    for (const [tool, args] of [
      ["update_company_settings", { currency: "EUR" }],
      ["invite_member", { email: "late@example.com" }],
      ["remove_member", { email: A.user.email }],
    ] as const) {
      expect(textOf(await callTool(token, tool, args)), tool).toContain("Forbidden (403)");
    }
    expect((await postTool(A.token, "list_orders")).status).toBe(200); // A's own admin is untouched
  });
});

describe("8, 9: a company whose placement is missing or wrong", () => {
  it("8: no tenants row means 503, never a fallback to the shared database", async () => {
    const lost = await createUser("Cross-tenant lost");
    await ownerSql(`DELETE FROM tenants WHERE org_id = $1`, [lost.orgId]);
    const response = await postTool(await tokenFor(lost), "list_orders");
    expect(response.status).toBe(503);
  });

  it("9: a binding this Worker doesn't have means 503, and no connection is opened", async () => {
    const ghost = await createUser("Cross-tenant ghost");
    await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = 'HYPERDRIVE_TENANT_GHOST' WHERE org_id = $1`, [ghost.orgId]);
    expect((await postTool(await tokenFor(ghost), "list_orders")).status).toBe(503);
    // A wrongly shaped name can't even be stored.
    await expect(
      ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = 'AUTH_DB' WHERE org_id = $1`, [ghost.orgId]),
    ).rejects.toThrow();
  });
});

describe("12: re-checking a tenant envelope before background work acts", () => {
  it("passes while the user is still a member, with their current placement", async () => {
    const check = await recheckEnvelope(envelopeFor({ orgId: B.user.orgId, userId: B.user.userId, requestId: crypto.randomUUID() }));
    expect(check).toMatchObject({ ok: true, tenant: { orgId: B.user.orgId, role: "admin", tier: "enterprise", databaseBinding: DEDICATED } });
  });

  it("refuses, with a recorded reason, once the user is removed", async () => {
    const worker = await createUser("Envelope member");
    await addMember(worker, A.user.orgId, "member");
    const envelope = envelopeFor({ orgId: A.user.orgId, userId: worker.userId, requestId: crypto.randomUUID() });
    expect((await recheckEnvelope(envelope)).ok).toBe(true);
    await removeMember(worker, A.user.orgId);
    expect(await recheckEnvelope(envelope)).toMatchObject({ ok: false, reason: "membership revoked" });
  });

  it("refuses an admin-only action once the user is demoted", async () => {
    const approver = await createUser("Envelope admin");
    await addMember(approver, C.user.orgId, "admin");
    const envelope = envelopeFor({ orgId: C.user.orgId, userId: approver.userId, requestId: crypto.randomUUID() });
    expect((await recheckEnvelope(envelope, ["admin"])).ok).toBe(true);
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ? AND "organizationId" = ?`)
      .bind(approver.userId, C.user.orgId)
      .run();
    expect(await recheckEnvelope(envelope, ["admin"])).toMatchObject({ ok: false, reason: "role no longer allowed" });
  });

  it("refuses an envelope that names a company the user never joined, or is malformed", async () => {
    const crossed = { orgId: B.user.orgId, userId: A.user.userId, requestId: crypto.randomUUID() };
    expect(await recheckEnvelope(crossed)).toMatchObject({ ok: false, reason: "membership revoked" });
    for (const bad of [null, {}, { ...crossed, requestId: "not-a-uuid" }, { ...crossed, orgId: "" }, { ...crossed, role: "admin" }]) {
      expect(await recheckEnvelope(bad), JSON.stringify(bad)).toMatchObject({ ok: false, reason: "malformed envelope" });
    }
  });

  it("refuses when the company has lost its placement", async () => {
    const gone = await createUser("Envelope gone");
    await ownerSql(`DELETE FROM tenants WHERE org_id = $1`, [gone.orgId]);
    const check = await recheckEnvelope({ orgId: gone.orgId, userId: gone.userId, requestId: crypto.randomUUID() });
    expect(check).toMatchObject({ ok: false, reason: "company not set up" });
  });
});

describe("step 10: each company's playbook skill reaches only that company", () => {
  const PLAYBOOK = skillUri("company-playbook");

  /** Each company's playbook names only its own things, so any of them elsewhere is a leak. */
  function playbookFor(self: Company): Record<string, unknown> {
    return {
      sales_targets: [{ metric: "revenue", period: "month", amount: 1000 }],
      product_terms: [{ product: `${self.prefix} Widget`, terms: `${self.prefix} terms: minimum order 5.` }],
      signoff_steps: [`${self.prefix} sign-off: the ${self.prefix} manager approves.`],
    };
  }

  beforeAll(async () => {
    // Set after the attacks above, which wrote other companies' names into each caller's own playbook.
    for (const self of [A, B, C]) {
      const body = await callConfirmed(self.token, "update_company_playbook", playbookFor(self));
      expect(body.result?.isError, textOf(body)).toBeFalsy();
    }
  });

  async function skillsAs(self: Company) {
    const json = async (method: string, params: Record<string, unknown> = {}, name?: string) =>
      (await (await postMcp(self.token, method, params, name)).json()) as unknown;
    return {
      list: await json("skills/list"),
      get: await json("skills/get", { uri: PLAYBOOK }),
      read: await json("resources/read", { uri: PLAYBOOK }, PLAYBOOK),
    };
  }

  for (const [selfName, others] of [
    ["A", ["B", "C"]],
    ["B", ["A", "C"]],
    ["C", ["A", "B"]],
  ] as const) {
    it(`${selfName} sees only its own playbook through skills/list, skills/get and resources/read`, async () => {
      const companies = { A: () => A, B: () => B, C: () => C };
      const self = companies[selfName]();
      const answers = await skillsAs(self);
      for (const [method, answer] of Object.entries(answers)) {
        expectNoLeak(`${selfName} ${method}`, answer, ...others.map((name) => companies[name]()));
      }
      // The control: get and read DO carry the caller's own playbook.
      expectOwn(`${selfName} skills/get + resources/read`, answers.read, self, `${self.prefix} sign-off`);
      expect(JSON.stringify(answers.list)).toContain(PLAYBOOK);
    });
  }

  it("the URI names no company, so there is nothing to ask for: the same URI gives each caller their own", async () => {
    const readAs = async (self: Company) =>
      JSON.stringify(await (await postMcp(self.token, "resources/read", { uri: PLAYBOOK }, PLAYBOOK)).json());
    expect(await readAs(A)).toContain("Amber sign-off");
    expect(await readAs(C)).toContain("Cobalt sign-off");
    expect(PLAYBOOK).not.toMatch(new RegExp([A, B, C].map((c) => c.user.orgId).join("|")));
  });

  it("B's playbook lives only in its own database", async () => {
    const count = `SELECT count(*)::int AS n FROM company_playbooks WHERE org_id = $1`;
    expect(await ownerSql(count, [B.user.orgId])).toEqual([{ n: 0 }]);
    expect(await ownerSql(count, [B.user.orgId], "northwind")).toEqual([{ n: 1 }]);
  });

  it("a member of A can't write A's playbook, and an admin of A can't reach C's", async () => {
    const helper = await createUser("Playbook helper");
    await addMember(helper, A.user.orgId, "member");
    const asMember = await callConfirmed(await tokenFor(helper, { orgId: A.user.orgId }), "update_company_playbook", { signoff_steps: ["Hijack."] });
    expect(asMember.result?.isError).toBe(true);
    // A token for a company the user isn't in is refused before any tool runs.
    expect((await postMcp(await tokenFor(A.user, { orgId: C.user.orgId }), "skills/get", { uri: PLAYBOOK })).status).not.toBe(200);
    expect(JSON.stringify(await (await postMcp(C.token, "resources/read", { uri: PLAYBOOK }, PLAYBOOK)).json())).not.toContain("Hijack.");
  });
});
