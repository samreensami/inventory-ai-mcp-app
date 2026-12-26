// The SQL of the two searches by meaning, in a file with no imports, so the
// Worker (src/search/policies.ts, src/search/products.ts), the query check and
// npm run explain:search all use exactly the same text.
//
// Each query names the company itself ($1), as the second guard behind
// row-level security, and reads only rows embedded by the same model ($3).

/**
 * Run before a vector search, in the same transaction. The HNSW index finds
 * the nearest vectors across EVERY company, and the company filter comes
 * after: with a small company beside a large one, the index's first
 * candidates could all be someone else's, so the search would come back short
 * or empty. iterative_scan (pgvector 0.8+) keeps scanning until enough rows
 * pass the filter. relaxed_order may return rows slightly out of order, so the
 * callers sort by similarity again. SET LOCAL: this transaction only.
 */
export const ITERATIVE_SCAN = "SET LOCAL hnsw.iterative_scan = relaxed_order";

export const POLICY_QUERIES = {
  // ORDER BY the distance itself, nearest first, with a LIMIT: the only shape
  // an HNSW index can use (lesson 19.13). 1 - distance is the similarity.
  nearestPassages: `
    SELECT p.document_id, d.title, p.line, p.content,
           1 - (p.embedding <=> $2::vector) AS similarity
    FROM policy_passages AS p
    JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
    WHERE p.org_id = $1 AND p.embedding_model = $3
    ORDER BY p.embedding <=> $2::vector
    LIMIT $4`,
  // Only when nothing came back: is it no policies at all, or another model's?
  modelsInUse: `SELECT embedding_model AS model, count(*)::int AS passages FROM policy_passages WHERE org_id = $1 GROUP BY 1 ORDER BY 1`,
} as const;

export const PRODUCT_QUERIES = {
  nearestProducts: `
    SELECT p.name, c.name AS category, p.list_price, p.description,
           1 - (p.description_embedding <=> $2::vector) AS similarity
    FROM products AS p
    JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
    WHERE p.org_id = $1 AND p.description_model = $3
    ORDER BY p.description_embedding <=> $2::vector
    LIMIT $4`,
  embeddedModels: `
    SELECT description_model AS model, count(*)::int AS products
    FROM products WHERE org_id = $1 AND description_model IS NOT NULL GROUP BY 1 ORDER BY 1`,
} as const;
