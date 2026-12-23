import { beforeAll, describe, expect, it } from "vitest";
import { MAX_RULES } from "../src/search/split";
import { type TestUser, addMember, callTool, createUser, postMcp, tokenFor, expectMissingScope, postTool, callConfirmed } from "./helpers";
import { ownerSql } from "./owner-db";

// Step 8, instruction 6: the admin-only add_policy_document tool. It splits a
// document into one passage per rule, embeds them through the AI binding (the
// test embedder here), and replaces the previous version in one transaction,
// for the caller's company only, on both tiers.

const NORTHWIND = "HYPERDRIVE_TENANT_NORTHWIND";
const SCOPES_WITHOUT_ADMIN = ["sales:read", "sales:write"];

const DISCOUNTS = "# Discounts\nOwner: Sales manager.\n\n1. Up to 10% off any order without approval.\n2. A new customer's first order gets at most 5% off.\n";
const DISCOUNTS_V2 = "# Discounts\nOwner: Sales manager.\n\n1. Up to 8% off any order without approval.\n";

let admin: TestUser;
let adminToken: string;
let memberToken: string;
let northwind: TestUser;
let northwindToken: string;

beforeAll(async () => {
  admin = await createUser("Policy admin");
  adminToken = await tokenFor(admin);
  const member = await createUser("Policy member");
  await addMember(member, admin.orgId, "member");
  memberToken = await tokenFor(member, { orgId: admin.orgId });
  const n = await createUser("Policy Northwind");
  await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [n.orgId, NORTHWIND]);
  northwind = { ...n, databaseBinding: NORTHWIND };
  northwindToken = await tokenFor(northwind);
});

const add = (token: string, document_id: string, text: string) => callConfirmed(token, "add_policy_document", { document_id, text });
const errorText = (body: Awaited<ReturnType<typeof add>>) => (body.result?.isError ? (body.result.content?.[0]?.text ?? "") : "");

describe("add_policy_document", () => {
  it("is listed as a destructive, idempotent write", async () => {
    const response = await postMcp(adminToken, "tools/list");
    const { result } = (await response.json()) as { result: { tools: { name: string; annotations?: Record<string, unknown> }[] } };
    expect(result.tools.find((t) => t.name === "add_policy_document")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it("saves one passage per rule, and search_sales_policy cites them", async () => {
    const body = await add(adminToken, "discounts", DISCOUNTS);
    expect(body.result?.structuredContent).toMatchObject({
      document_id: "discounts",
      title: "Discounts",
      version: 1,
      passages: [
        { line: 4, content: "Up to 10% off any order without approval." },
        { line: 5, content: "A new customer's first order gets at most 5% off." },
      ],
      model: "test-lexicon-v1",
    });
    const search = await callTool(adminToken, "search_sales_policy", { question: "Can a new customer get a discount on their first order?" });
    expect(search.result?.content?.[0]?.text).toContain("discounts, line 5");
    // The member reads what the admin wrote: same company.
    const asMember = await callTool(memberToken, "search_sales_policy", { question: "Can a new customer get a discount on their first order?" });
    expect(asMember.result?.content?.[0]?.text).toContain("discounts, line 5");
  });

  it("replaces the previous version as a whole", async () => {
    const body = await add(adminToken, "discounts", DISCOUNTS_V2);
    expect(body.result?.structuredContent).toMatchObject({ version: 2, passages: [{ line: 4, content: "Up to 8% off any order without approval." }] });
    const rows = await ownerSql(`SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'discounts'`, [admin.orgId]);
    expect(rows).toEqual([{ line: 4, content: "Up to 8% off any order without approval." }]);
    const [doc] = await ownerSql<{ updated_by: string }>(`SELECT updated_by FROM policy_documents WHERE org_id = $1 AND document_id = 'discounts'`, [admin.orgId]);
    expect(doc?.updated_by).toBe(admin.userId);
  });

  it("refuses members with a 403, and saves nothing", async () => {
    const body = await add(memberToken, "returns", "# Returns\n1. Anything goes.");
    expect(errorText(body)).toContain("Forbidden (403): only company admins");
    expect(await ownerSql(`SELECT 1 FROM policy_documents WHERE org_id = $1 AND document_id = 'returns'`, [admin.orgId])).toEqual([]);
  });

  it("refuses an admin whose connection lacks the company:admin scope", async () => {
    const token = await tokenFor(admin, { scopes: SCOPES_WITHOUT_ADMIN });
    await expectMissingScope(await postTool(token, "add_policy_document", { document_id: "returns", text: "# Returns\n1. A rule." }), "company:admin");
  });

  it("refuses documents that are too large, with a clear reason", async () => {
    const many = ["# Many", ...Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule number ${i + 1}.`)].join("\n");
    expect(errorText(await add(adminToken, "many", many))).toContain(`the most accepted is ${MAX_RULES}`);
    expect(errorText(await add(adminToken, "big", `# Big\n1. ${"x".repeat(20_100)}`))).toContain("the most accepted is 20000");
    const huge = await add(adminToken, "huge", "x".repeat(25_000));
    expect(huge.result?.isError ?? huge.error !== undefined).toBe(true);
    expect(await ownerSql(`SELECT document_id FROM policy_documents WHERE org_id = $1 AND document_id IN ('many', 'big', 'huge')`, [admin.orgId])).toEqual([]);
  });

  it("refuses a document with no title or no numbered rules, and a bad document_id", async () => {
    expect(errorText(await add(adminToken, "returns", "1. A rule with no title."))).toContain("title line");
    expect(errorText(await add(adminToken, "returns", "# Returns\nJust a paragraph."))).toContain("no numbered rules");
    const bad = await add(adminToken, "../Returns", "# Returns\n1. A rule.");
    expect(bad.result?.isError ?? bad.error !== undefined).toBe(true);
  });

  it("writes an enterprise company's policy to its own database only (tenant isolation)", async () => {
    await add(northwindToken, "discounts", "# Discounts\n1. Northwind gives at most 5% off without approval.\n");
    expect(await ownerSql(`SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1`, [northwind.orgId], "northwind")).toEqual([{ n: 1 }]);
    expect(await ownerSql(`SELECT 1 FROM policy_passages WHERE org_id = $1`, [northwind.orgId])).toEqual([]);
    // The same document_id in two companies: two separate documents.
    const mine = await callTool(adminToken, "search_sales_policy", { question: "How much discount without approval?" });
    expect(JSON.stringify(mine)).not.toContain("Northwind gives");
  });
});
