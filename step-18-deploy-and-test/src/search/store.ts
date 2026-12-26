// Writing passages and product embeddings, for one company, inside its
// forTenant() transaction (or the loader's equivalent, with the company set).
// Used by npm run embed (scripts/embed.ts), the tests, and the admin-only
// add_policy_document tool, so all three write the same way.
//
// Embedding happens BEFORE the transaction opens (the caller passes the
// vectors in), so a slow call to Workers AI never holds a database connection.
// Every statement also names the company itself ($1), as a second guard
// behind row-level security (the query check in test/query-check.test.ts).
import type { TenantDb } from "../db/tenant";
// ".ts" written out: npm run embed loads this file in Node, which needs it.
import { DIMENSIONS, type EmbeddingModel, toSqlVector } from "./embed.ts";
import type { Passage } from "./split";

export const STORE_QUERIES = {
  upsertDocument: `
    INSERT INTO policy_documents (org_id, document_id, title, updated_by)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (org_id, document_id) DO UPDATE
      SET title = EXCLUDED.title,
          version = policy_documents.version + 1,
          updated_at = now(),
          updated_by = EXCLUDED.updated_by
    WHERE policy_documents.org_id = $1
    RETURNING version`,
  deletePassages: `DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`,
  // One statement for every passage: the arrays line up by position.
  insertPassages: `
    INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_md5)
    SELECT $1, $2, p.line, p.content, p.embedding::vector, $3, md5(p.content)
    FROM unnest($4::int[], $5::text[], $6::text[]) AS p(line, content, embedding)`,
  documentsNotIn: `SELECT document_id FROM policy_documents WHERE org_id = $1 AND NOT (document_id = ANY($2::text[])) ORDER BY 1`,
  deleteDocument: `DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2`,
  productsToEmbed: `
    SELECT product_id, description
    FROM products
    WHERE org_id = $1 AND description IS NOT NULL
    ORDER BY product_id`,
  saveProductEmbedding: `
    UPDATE products
    SET description_embedding = $3::vector, description_model = $4, description_embedded_md5 = md5($5::text)
    WHERE org_id = $1 AND product_id = $2 AND description = $5`,
} as const;

export interface DocumentToStore {
  documentId: string;
  title: string;
  passages: Passage[];
}

export interface Embedded {
  model: EmbeddingModel;
  /** One vector per passage, in the same order. */
  vectors: number[][];
}

/**
 * Replaces one document and all its passages for the company in `db`: the
 * old passages go and the new ones arrive in the same transaction, so a
 * search never sees half of each. Returns the document's new version.
 */
export async function replacePolicyDocument(db: TenantDb, doc: DocumentToStore, embedded: Embedded, updatedBy: string): Promise<number> {
  if (embedded.vectors.length !== doc.passages.length) {
    throw new Error(`${doc.passages.length} passages but ${embedded.vectors.length} embeddings.`);
  }
  if (embedded.vectors.some((v) => v.length !== DIMENSIONS)) throw new Error(`Every embedding must have ${DIMENSIONS} numbers.`);
  const [row] = await db.query<{ version: number }>(STORE_QUERIES.upsertDocument, [db.orgId, doc.documentId, doc.title, updatedBy]);
  await db.query(STORE_QUERIES.deletePassages, [db.orgId, doc.documentId]);
  await db.query(STORE_QUERIES.insertPassages, [
    db.orgId,
    doc.documentId,
    embedded.model,
    doc.passages.map((p) => p.line),
    doc.passages.map((p) => p.content),
    embedded.vectors.map(toSqlVector),
  ]);
  return row!.version;
}

/** Removes documents the company no longer has (the loader keeps only what documents.json says counts). */
export async function removeOtherDocuments(db: TenantDb, keep: string[]): Promise<string[]> {
  const gone = (await db.query<{ document_id: string }>(STORE_QUERIES.documentsNotIn, [db.orgId, keep])).map((r) => r.document_id);
  for (const id of gone) await db.query(STORE_QUERIES.deleteDocument, [db.orgId, id]);
  return gone;
}

export interface ProductDescription {
  product_id: string;
  description: string;
}

export async function productsToEmbed(db: TenantDb): Promise<ProductDescription[]> {
  return db.query<ProductDescription & Record<string, unknown>>(STORE_QUERIES.productsToEmbed, [db.orgId]);
}

/** Saves each product's embedding, only if its description is still the one that was embedded. Returns how many were saved. */
export async function saveProductEmbeddings(db: TenantDb, products: ProductDescription[], embedded: Embedded): Promise<number> {
  let saved = 0;
  for (const [i, p] of products.entries()) {
    const rows = await db.query(`${STORE_QUERIES.saveProductEmbedding} RETURNING product_id`, [
      db.orgId,
      p.product_id,
      toSqlVector(embedded.vectors[i]!),
      embedded.model,
      p.description,
    ]);
    saved += rows.length;
  }
  return saved;
}
