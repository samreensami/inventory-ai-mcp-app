import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import { BGE_M3, DIMENSIONS, TEST_LEXICON, checkVectors, embedderFor, testEmbedder, workersAiEmbedder } from "../src/search/embed";
import { MAX_RULES, splitPolicy } from "../src/search/split";
import { type DocumentToStore, productsToEmbed, removeOtherDocuments, replacePolicyDocument, saveProductEmbeddings } from "../src/search/store";
import { type TestUser, createUser } from "./helpers";
import { ownerSql } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// Step 8, instruction 4: the embedders, splitting one passage per rule, and
// storing passages and product embeddings as one company.

const testEnv = env as unknown as { EMBEDDINGS?: string; TEST_POLICIES: Record<string, DocumentToStore[]> };
const NORTHWIND = "HYPERDRIVE_TENANT_NORTHWIND";

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! ** 2;
    nb += b[i]! ** 2;
  }
  return dot / Math.sqrt(na * nb);
}

describe("the embedders", () => {
  it("tests use the test embedder, never Workers AI", () => {
    expect(testEnv.EMBEDDINGS).toBe("test");
    expect(embedderFor(env).model).toBe(TEST_LEXICON);
  });

  it("the test embedder gives 1,024 numbers per text, the same every time", async () => {
    const e = testEmbedder();
    const [first, again] = [await e.embed(["Unopened goods can be returned."]), await e.embed(["Unopened goods can be returned."])];
    expect(first[0]).toHaveLength(DIMENSIONS);
    expect(first).toEqual(again);
  });

  it("the test embedder puts words that mean the same thing close together", async () => {
    const [question, rule, other] = await testEmbedder().embed([
      "Can a customer get a refund on something they bought?",
      "Unopened goods can be returned within 14 days for a full refund.",
      "Business customers pay invoices within 45 days of the invoice date.",
    ]);
    expect(cosine(question!, rule!)).toBeGreaterThan(cosine(question!, other!));
  });

  it("refuses an empty text, and too many texts in one call", async () => {
    await expect(testEmbedder().embed([])).rejects.toThrow("Nothing to embed");
    await expect(testEmbedder().embed(["  "])).rejects.toThrow("empty text");
    await expect(testEmbedder().embed(Array.from({ length: 101 }, () => "x"))).rejects.toThrow("At most 100");
  });

  it("fails loudly unless Workers AI returns 1,024 numbers per text", async () => {
    const fake = (data: unknown) => ({ run: async () => ({ data }) }) as unknown as Ai;
    const good = Array.from({ length: DIMENSIONS }, () => 0.1);
    await expect(workersAiEmbedder(fake([good])).embed(["one"])).resolves.toEqual([good]);
    await expect(workersAiEmbedder(fake([[0.1, 0.2, 0.3]])).embed(["one"])).rejects.toThrow("has 3 numbers, not 1024");
    await expect(workersAiEmbedder(fake([good])).embed(["one", "two"])).rejects.toThrow("returned 1 embeddings for 2 texts");
    await expect(workersAiEmbedder(fake([[...good.slice(1), Number.NaN]])).embed(["one"])).rejects.toThrow("finite number");
    expect(workersAiEmbedder(fake([good])).model).toBe(BGE_M3);
  });

  it("checkVectors refuses a response with no data at all", () => {
    expect(() => checkVectors({ shape: [1, 1024] }, 1, "test")).toThrow("returned no embeddings");
  });
});

describe("one passage per rule", () => {
  it("keeps each rule with the line it is on in the file", () => {
    const doc = splitPolicy("# Discounts\nOwner: Sales manager.\n\n1. Up to 10% without approval.\n2. Above 10% needs approval.\n");
    expect(doc).toEqual({
      title: "Discounts",
      passages: [
        { line: 4, content: "Up to 10% without approval." },
        { line: 5, content: "Above 10% needs approval." },
      ],
    });
  });

  it("splits the policies in policies/ for both companies, and skips the documents that don't count", () => {
    const shared = testEnv.TEST_POLICIES["shared-company"]!;
    const northwind = testEnv.TEST_POLICIES.northwind!;
    expect(shared.map((d) => d.documentId)).toEqual(["discounts", "returns", "credit-terms"]);
    // The old pasted email is listed as not counting, so it is never loaded.
    expect(northwind.map((d) => d.documentId)).toEqual(["discounts", "returns", "credit-terms"]);
    expect(shared[0]!.passages[0]).toEqual({ line: 4, content: "A salesperson may give a discount of up to 10% on any order without approval." });
    expect(northwind[0]!.passages[2]).toEqual({ line: 6, content: "No order may get a discount above 10% of its total." });
  });

  it("refuses a document with no title, no rules, too many rules or too much text", () => {
    expect(() => splitPolicy("1. A rule.")).toThrow("title line");
    expect(() => splitPolicy("# Title\nJust prose.")).toThrow("no numbered rules");
    const many = ["# Many", ...Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule ${i + 1}.`)].join("\n");
    expect(() => splitPolicy(many)).toThrow(`the most accepted is ${MAX_RULES}`);
    expect(() => splitPolicy(`# Big\n1. ${"x".repeat(20_001)}`)).toThrow("characters");
  });
});

describe("storing passages and product embeddings, as one company", () => {
  let a: TestUser;
  let northwind: TestUser;

  beforeAll(async () => {
    a = await createUser("Embed store A");
    await seedFixture(a.orgId);
    await ownerSql(`UPDATE products SET description = 'Long-grain rice in a 5 kg bag.' WHERE org_id = $1`, [a.orgId]);
    const n = await createUser("Embed store Northwind");
    await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [n.orgId, NORTHWIND]);
    northwind = { ...n, databaseBinding: NORTHWIND };
  });

  async function load(user: TestUser, docs: DocumentToStore[]): Promise<number[]> {
    const embedder = testEmbedder();
    const versions: number[] = [];
    for (const doc of docs) {
      const vectors = await embedder.embed(doc.passages.map((p) => p.content));
      versions.push(await forTenant(user, (db) => replacePolicyDocument(db, doc, { model: embedder.model, vectors }, user.userId)));
    }
    return versions;
  }

  it("writes every rule of every document, with its model and line", async () => {
    expect(await load(a, testEnv.TEST_POLICIES["shared-company"]!)).toEqual([1, 1, 1]);
    const rows = await ownerSql<{ document_id: string; n: number; model: string }>(
      `SELECT document_id, count(*)::int AS n, min(embedding_model) AS model FROM policy_passages WHERE org_id = $1 GROUP BY 1 ORDER BY 1`,
      [a.orgId],
    );
    expect(rows).toEqual([
      { document_id: "credit-terms", n: 4, model: TEST_LEXICON },
      { document_id: "discounts", n: 5, model: TEST_LEXICON },
      { document_id: "returns", n: 4, model: TEST_LEXICON },
    ]);
  });

  it("replaces a document as a whole, and counts its versions", async () => {
    const shorter: DocumentToStore = { documentId: "returns", title: "Returns", passages: [{ line: 4, content: "No returns on sale items." }] };
    expect(await load(a, [shorter])).toEqual([2]);
    expect(await ownerSql(`SELECT line, content FROM policy_passages WHERE org_id = $1 AND document_id = 'returns'`, [a.orgId])).toEqual([
      { line: 4, content: "No returns on sale items." },
    ]);
  });

  it("removes documents the company no longer has", async () => {
    const removed = await forTenant(a, (db) => removeOtherDocuments(db, ["discounts", "returns"]));
    expect(removed).toEqual(["credit-terms"]);
    expect(await ownerSql(`SELECT 1 FROM policy_passages WHERE org_id = $1 AND document_id = 'credit-terms'`, [a.orgId])).toEqual([]);
  });

  it("embeds the company's own product descriptions, and only those", async () => {
    const embedder = testEmbedder();
    const saved = await forTenant(a, async (db) => {
      const products = await productsToEmbed(db);
      expect(products.length).toBeGreaterThan(0);
      return saveProductEmbeddings(db, products, { model: embedder.model, vectors: await embedder.embed(products.map((p) => p.description)) });
    });
    const [counts] = await ownerSql<{ all: number; embedded: number }>(
      `SELECT count(*)::int AS all, count(description_embedding)::int AS embedded FROM products WHERE org_id = $1`,
      [a.orgId],
    );
    expect(counts).toEqual({ all: saved, embedded: saved });
    // The demo company's products, in the same table, are untouched.
    expect(await ownerSql(`SELECT 1 FROM products WHERE org_id = 'demo-company' AND description_embedding IS NOT NULL`)).toEqual([]);
  });

  it("writes Northwind's policies to Northwind's own database only", async () => {
    await load(northwind, testEnv.TEST_POLICIES.northwind!);
    expect(await ownerSql(`SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1`, [northwind.orgId], "northwind")).toEqual([{ n: 13 }]);
    expect(await ownerSql(`SELECT 1 FROM policy_passages WHERE org_id = $1`, [northwind.orgId])).toEqual([]);
  });
});
