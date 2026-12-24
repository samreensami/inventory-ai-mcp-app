import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import { BGE_M3, testEmbedder } from "../src/search/embed";
import { type DocumentToStore, productsToEmbed, replacePolicyDocument, saveProductEmbeddings } from "../src/search/store";
import { type TestUser, callTool, createUser, postMcp, tokenFor } from "./helpers";
import { type TestDb, ownerSql } from "./owner-db";

// Step 8, instruction 5: search_sales_policy and find_products, called through
// /mcp as each company. Every answer must cite document and line, abstain
// when nothing is close, and stay inside the caller's company on both tiers:
//
//   shared     the shared-tier company, with policies/shared-company
//   northwind  an enterprise company in its own database, with policies/northwind
//   empty      a shared-tier company with no policies and no products
//
// The two companies' policies give different answers to the same question
// (a new customer's first order: at most 5% off, or no discount at all), so a
// leak shows up as the other company's rule.

const POLICIES = (env as unknown as { TEST_POLICIES: Record<string, DocumentToStore[]> }).TEST_POLICIES;
const NORTHWIND = "HYPERDRIVE_TENANT_NORTHWIND";
const SHARED_NEW_CUSTOMER = "A new customer's first order may get at most 5% off, whatever its size.";
const NORTHWIND_NEW_CUSTOMER = "A new customer's first order gets no discount.";

interface Company {
  user: TestUser;
  token: string;
}

interface PolicyResult {
  passages: { document_id: string; line: number; content: string; similarity: number }[];
  abstained: boolean;
  model: string;
}

interface ProductResult {
  products: { name: string; similarity: number }[];
  abstained: boolean;
}

let shared: Company;
let northwind: Company;
let empty: Company;

async function loadPolicies(user: TestUser, docs: DocumentToStore[]): Promise<void> {
  const embedder = testEmbedder();
  for (const doc of docs) {
    const vectors = await embedder.embed(doc.passages.map((p) => p.content));
    await forTenant(user, (db) => replacePolicyDocument(db, doc, { model: embedder.model, vectors }, user.userId));
  }
}

/** Two described products, named after the company, embedded with the test embedder. */
async function loadProducts(user: TestUser, prefix: string, db: TestDb): Promise<void> {
  await ownerSql(`INSERT INTO categories (org_id, name) VALUES ($1, $2)`, [user.orgId, `${prefix} Grocery`], db);
  for (const [name, description] of [
    [`${prefix} Sunflower Oil 5L`, "Refined sunflower cooking oil in a 5 litre bottle, good for frying."],
    [`${prefix} Masoor Dal 1kg`, "Split red lentils that cook soft in about 20 minutes, for everyday dal."],
  ]) {
    await ownerSql(
      `INSERT INTO products (org_id, category_id, name, list_price, description)
       SELECT $1, category_id, $2, 900, $3 FROM categories WHERE org_id = $1`,
      [user.orgId, name, description],
      db,
    );
  }
  const embedder = testEmbedder();
  await forTenant(user, async (tdb) => {
    const products = await productsToEmbed(tdb);
    await saveProductEmbeddings(tdb, products, { model: embedder.model, vectors: await embedder.embed(products.map((p) => p.description)) });
  });
}

async function company(name: string, enterprise = false): Promise<Company> {
  let user = await createUser(name);
  if (enterprise) {
    await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [user.orgId, NORTHWIND]);
    user = { ...user, databaseBinding: NORTHWIND };
  }
  return { user, token: await tokenFor(user) };
}

beforeAll(async () => {
  shared = await company("Search shared");
  northwind = await company("Search Northwind", true);
  empty = await company("Search empty");
  await loadPolicies(shared.user, POLICIES["shared-company"]!);
  await loadPolicies(northwind.user, POLICIES.northwind!);
  await loadProducts(shared.user, "Saffron", "shared");
  await loadProducts(northwind.user, "Northwind", "northwind");
});

async function searchPolicy(c: Company, question: string) {
  const body = await callTool(c.token, "search_sales_policy", { question });
  return { body, result: body.result?.structuredContent as unknown as PolicyResult, text: body.result?.content?.[0]?.text ?? "" };
}

async function findProducts(c: Company, query: string) {
  const body = await callTool(c.token, "find_products", { query });
  return { body, result: body.result?.structuredContent as unknown as ProductResult, text: body.result?.content?.[0]?.text ?? "" };
}

describe("the search tools", () => {
  it("are listed as read-only", async () => {
    const response = await postMcp(shared.token, "tools/list");
    const { result } = (await response.json()) as { result: { tools: { name: string; annotations?: Record<string, unknown> }[] } };
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = result.tools.find((t) => t.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    }
  });

  it("refuse a question that is too short", async () => {
    const body = await callTool(shared.token, "search_sales_policy", { question: "a" });
    expect(body.result?.isError ?? body.error !== undefined).toBe(true);
  });
});

describe("search_sales_policy", () => {
  it("finds the rule, and cites its document and line", async () => {
    const { result, text } = await searchPolicy(shared, "Can a new customer get a discount on their first order?");
    expect(result.abstained).toBe(false);
    expect(result.passages).toContainEqual(expect.objectContaining({ document_id: "discounts", line: 7, content: SHARED_NEW_CUSTOMER }));
    expect(text).toContain("discounts, line 7");
    // Nearest first, and every one at or above the threshold.
    const sims = result.passages.map((p) => p.similarity);
    expect([...sims].sort((x, y) => y - x)).toEqual(sims);
    expect(Math.min(...sims)).toBeGreaterThanOrEqual(0.3);
  });

  it("abstains on a question the policies don't cover", async () => {
    const { result, text } = await searchPolicy(shared, "What is the capital of France?");
    expect(result).toMatchObject({ abstained: true, passages: [] });
    expect(text).toContain("don't cover it");
  });

  it("gives each company its own rule for the same question (tenant isolation, both tiers)", async () => {
    const question = "Can a new customer get a discount on their first order?";
    const mine = await searchPolicy(shared, question);
    const theirs = await searchPolicy(northwind, question);
    expect(theirs.result.passages).toContainEqual(expect.objectContaining({ document_id: "discounts", line: 7, content: NORTHWIND_NEW_CUSTOMER }));
    expect(JSON.stringify(mine.body)).not.toContain(NORTHWIND_NEW_CUSTOMER);
    expect(JSON.stringify(theirs.body)).not.toContain(SHARED_NEW_CUSTOMER);
  });

  it("never returns another company's rules, whatever is asked", async () => {
    // Words straight from Northwind's own rules, asked by the shared company.
    const { body } = await searchPolicy(shared, "interest of 2% a month on invoices more than 30 days overdue, signed credit application");
    for (const doc of POLICIES.northwind!) {
      for (const p of doc.passages) {
        if (POLICIES["shared-company"]!.some((d) => d.passages.some((q) => q.content === p.content))) continue;
        expect(JSON.stringify(body)).not.toContain(p.content);
      }
    }
  });

  it("says so when the company has no policies, rather than searching anyone else's", async () => {
    const body = await callTool(empty.token, "search_sales_policy", { question: "Can a new customer get a discount?" });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("no sales policies loaded");
  });

  it("refuses to compare with passages from another model", async () => {
    const other = await company("Search other model");
    const vector = `[${Array.from({ length: 1024 }, () => 0.01).join(",")}]`;
    await ownerSql(`INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'discounts', 'Discounts', 'test')`, [other.user.orgId]);
    await ownerSql(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_md5)
       VALUES ($1, 'discounts', 4, 'Up to 10% off.', $2::vector, $3, md5('Up to 10% off.'))`,
      [other.user.orgId, vector, BGE_M3],
    );
    const body = await callTool(other.token, "search_sales_policy", { question: "Can I give 10% off?" });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain(`embedded with ${BGE_M3}`);
  });
});

describe("find_products", () => {
  it("finds a product by what it is for", async () => {
    const { result, text } = await findProducts(shared, "cooking oil for frying");
    expect(result.abstained).toBe(false);
    expect(result.products[0]?.name).toBe("Saffron Sunflower Oil 5L");
    expect(text).toContain("Saffron Sunflower Oil 5L");
  });

  it("abstains when nothing in the catalog fits", async () => {
    const { result } = await findProducts(shared, "a phone charger with a USB cable");
    expect(result).toMatchObject({ abstained: true, products: [] });
  });

  it("returns only the caller's own products, on both tiers", async () => {
    const mine = await findProducts(shared, "lentils that cook fast");
    const theirs = await findProducts(northwind, "lentils that cook fast");
    expect(mine.result.products[0]?.name).toBe("Saffron Masoor Dal 1kg");
    expect(theirs.result.products[0]?.name).toBe("Northwind Masoor Dal 1kg");
    expect(JSON.stringify(mine.body)).not.toContain("Northwind ");
    expect(JSON.stringify(theirs.body)).not.toContain("Saffron");
  });

  it("says so when the company has nothing searchable", async () => {
    const body = await callTool(empty.token, "find_products", { query: "cooking oil for frying" });
    expect(body.result?.isError).toBe(true);
    expect(body.result?.content?.[0]?.text).toContain("searchable description");
  });
});
