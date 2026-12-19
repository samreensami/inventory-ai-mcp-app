import { beforeAll, describe, expect, it } from "vitest";
import { DatabaseUnavailableError, forTenant } from "../src/db/tenant";
import { type TestUser, createUser } from "./helpers";
import { type TestDb, ownerSql } from "./owner-db";

// Migration 0009 (step 8): pgvector, policy documents and passages, and
// product descriptions. These check the database itself, as the Worker's role
// inside forTenant() and as the owner looking from outside the policies, on
// both of the run's databases (shared, and Northwind's stand-in).

const NORTHWIND = "HYPERDRIVE_TENANT_NORTHWIND";
const MODEL = "test-model";

/** A vector literal of `dims` numbers, pointing in a direction picked by `seed`. */
function vector(seed: number, dims = 1024): string {
  return `[${Array.from({ length: dims }, (_, i) => ((((i + 1) * (seed + 3)) % 17) / 17 + 0.01).toFixed(4)).join(",")}]`;
}

/** The SQL that adds a document and one passage for the company set in the transaction. */
const ADD_DOCUMENT = `INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, $2, $3, 'test')`;
const ADD_PASSAGE = `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_md5)
                     VALUES ($1, $2, $3, $4, $5::vector, $6, md5($4))`;

/** The Postgres error code behind a forTenant failure (forTenant hides the cause from callers). */
async function sqlErrorCode(work: Promise<unknown>): Promise<string | undefined> {
  try {
    await work;
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) return (error.cause as { code?: string }).code;
    throw error;
  }
  return undefined;
}

let a: TestUser;
let b: TestUser;
let northwind: TestUser & { databaseBinding: string };

beforeAll(async () => {
  a = await createUser("Search schema A");
  b = await createUser("Search schema B");
  const n = await createUser("Search schema Northwind");
  await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [n.orgId, NORTHWIND]);
  northwind = { ...n, databaseBinding: NORTHWIND };

  // One document with one rule for each company, written as that company.
  for (const [user, rule] of [
    [a, "A discount above 10% needs a manager's approval."],
    [b, "Opened items can be returned within 7 days."],
    [northwind, "Credit terms are 30 days from the invoice date."],
  ] as const) {
    await forTenant(user, async (db) => {
      await db.query(ADD_DOCUMENT, [db.orgId, "rules", "Rules"]);
      await db.query(ADD_PASSAGE, [db.orgId, "rules", 3, rule, vector(1), MODEL]);
    });
  }
});

describe("pgvector and the new columns", () => {
  for (const db of ["shared", "northwind"] as TestDb[]) {
    it(`are on the ${db} database, with 1,024-dimension vectors`, async () => {
      expect(await ownerSql(`SELECT extname FROM pg_extension WHERE extname = 'vector'`, [], db)).toEqual([{ extname: "vector" }]);
      const columns = await ownerSql<{ col: string; type: string }>(
        `SELECT a.attrelid::regclass::text || '.' || a.attname AS col, format_type(a.atttypid, a.atttypmod) AS type
         FROM pg_attribute a
         WHERE a.attrelid IN ('policy_passages'::regclass, 'products'::regclass)
           AND a.attname IN ('embedding', 'description_embedding') ORDER BY 1`,
        [],
        db,
      );
      expect(columns).toEqual([
        { col: "policy_passages.embedding", type: "vector(1024)" },
        { col: "products.description_embedding", type: "vector(1024)" },
      ]);
    });

    it(`gives every sample product a description on the ${db} database`, async () => {
      expect(
        await ownerSql(`SELECT name FROM products WHERE org_id = 'demo-company' AND description IS NULL`, [], db),
      ).toEqual([]);
    });
  }

  it("has an HNSW index measuring by cosine distance on both embedding columns", async () => {
    const indexes = await ownerSql<{ name: string; def: string }>(
      `SELECT indexname AS name, indexdef AS def FROM pg_indexes WHERE indexdef LIKE '%USING hnsw%' ORDER BY 1`,
    );
    expect(indexes.map((i) => i.name)).toEqual(["policy_passages_embedding_idx", "products_description_embedding_idx"]);
    for (const index of indexes) expect(index.def).toContain("vector_cosine_ops");
  });
});

describe("the Worker's role on the new tables", () => {
  it("may write a product's embedding columns, and no other product column", async () => {
    const rows = await ownerSql<{ col: string }>(
      `SELECT attname AS col FROM pg_attribute
       WHERE attrelid = 'products'::regclass AND attnum > 0 AND NOT attisdropped
         AND has_column_privilege('stockroom_connector', 'products', attname, 'UPDATE')
       ORDER BY 1`,
    );
    expect(rows.map((r) => r.col)).toEqual(["description_embedded_md5", "description_embedding", "description_model"]);
  });

  it("reads only its own company's passages", async () => {
    const seen = await forTenant(a, (db) => db.query<{ org_id: string }>(`SELECT org_id FROM policy_passages`));
    expect(seen.map((r) => r.org_id)).toEqual([a.orgId]);
  });

  it("can't write a passage for another company (row-level security, 42501)", async () => {
    const code = await sqlErrorCode(
      forTenant(a, (db) => db.query(ADD_PASSAGE, [b.orgId, "rules", 4, "Sneaky rule.", vector(2), MODEL])),
    );
    expect(code).toBe("42501");
    expect(await ownerSql(`SELECT line FROM policy_passages WHERE org_id = $1`, [b.orgId])).toEqual([{ line: 3 }]);
  });

  it("can't attach a passage to a document of another company (foreign key, 23503)", async () => {
    // A's own row, pointing at a document id only B has.
    await forTenant(b, (db) => db.query(ADD_DOCUMENT, [db.orgId, "b-only", "B only"]));
    const code = await sqlErrorCode(forTenant(a, (db) => db.query(ADD_PASSAGE, [db.orgId, "b-only", 1, "Rule.", vector(3), MODEL])));
    expect(code).toBe("23503");
  });
});

describe("what the columns refuse", () => {
  it("a vector of the wrong length (22000)", async () => {
    const code = await sqlErrorCode(
      forTenant(a, (db) => db.query(ADD_PASSAGE, [db.orgId, "rules", 5, "Short vector.", vector(4, 3), MODEL])),
    );
    expect(code).toBe("22000");
  });

  it("an embedding made from different text than the passage holds (23514)", async () => {
    const code = await sqlErrorCode(
      forTenant(a, (db) =>
        db.query(
          `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_md5)
           VALUES ($1, 'rules', 6, 'The current text.', $2::vector, $3, md5('An older text.'))`,
          [db.orgId, vector(5), MODEL],
        ),
      ),
    );
    expect(code).toBe("23514");
  });

  it("changing a rule's text without embedding it again (23514), even for the owner", async () => {
    await expect(
      ownerSql(`UPDATE policy_passages SET content = 'Edited without embedding.' WHERE org_id = $1 AND line = 3`, [a.orgId]),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("changing a product's description without embedding it again (23514)", async () => {
    await ownerSql(
      `UPDATE products SET description_embedding = $1::vector, description_model = $2, description_embedded_md5 = md5(description)
       WHERE org_id = 'demo-company' AND name = 'Basmati Rice 5kg'`,
      [vector(6), MODEL],
    );
    await expect(
      ownerSql(`UPDATE products SET description = 'A new description.' WHERE org_id = 'demo-company' AND name = 'Basmati Rice 5kg'`),
    ).rejects.toMatchObject({ code: "23514" });
    // Leave the shared demo product as the migration made it.
    await ownerSql(
      `UPDATE products SET description_embedding = NULL, description_model = NULL, description_embedded_md5 = NULL
       WHERE org_id = 'demo-company' AND name = 'Basmati Rice 5kg'`,
    );
  });

  it("deleting a document deletes its passages", async () => {
    await forTenant(b, async (db) => {
      await db.query(ADD_DOCUMENT, [db.orgId, "temporary", "Temporary"]);
      await db.query(ADD_PASSAGE, [db.orgId, "temporary", 1, "Temporary rule.", vector(7), MODEL]);
      await db.query(`DELETE FROM policy_documents WHERE org_id = $1 AND document_id = 'temporary'`, [db.orgId]);
    });
    expect(await ownerSql(`SELECT 1 FROM policy_passages WHERE org_id = $1 AND document_id = 'temporary'`, [b.orgId])).toEqual([]);
  });
});

describe("the enterprise tier", () => {
  it("keeps Northwind's passages in its own database, never in the shared one", async () => {
    expect(await ownerSql(`SELECT content FROM policy_passages WHERE org_id = $1`, [northwind.orgId], "northwind")).toEqual([
      { content: "Credit terms are 30 days from the invoice date." },
    ]);
    expect(await ownerSql(`SELECT 1 FROM policy_passages WHERE org_id = $1`, [northwind.orgId])).toEqual([]);
    expect(await ownerSql(`SELECT 1 FROM policy_documents WHERE org_id = $1`, [northwind.orgId])).toEqual([]);
  });
});
