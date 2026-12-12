// Find the company's products by the meaning of their descriptions ("something
// for frying", "lentils that cook fast"). Same rules as the policy search
// (src/search/policies.ts): the query's embedding is made first, the search
// runs inside forTenant() under row-level security, it reads only rows made
// by the same model, and it abstains below the threshold.
import { RecoverableError, type TenantDb } from "../db/tenant";
import { type EmbeddingModel, THRESHOLDS, toSqlVector } from "./embed";

export const MAX_PRODUCTS = 5;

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

export interface ProductHit {
  name: string;
  category: string;
  list_price: number;
  description: string;
  similarity: number;
}

export interface ProductSearchResult {
  products: ProductHit[];
  abstained: boolean;
  message: string | null;
  model: EmbeddingModel;
  threshold: number;
}

export const NO_PRODUCT_MESSAGE =
  "No product's description is close enough to this request. Tell the user the catalog has nothing that fits, " +
  "and don't suggest products that weren't returned.";

const round = (n: number) => Math.round(n * 1000) / 1000;

export async function searchProducts(db: TenantDb, queryVector: number[], model: EmbeddingModel, limit = MAX_PRODUCTS): Promise<ProductSearchResult> {
  const threshold = THRESHOLDS[model];
  const rows = await db.query<{ name: string; category: string; list_price: string; description: string; similarity: number | string }>(
    PRODUCT_QUERIES.nearestProducts,
    [db.orgId, toSqlVector(queryVector), model, limit],
  );

  if (rows.length === 0) {
    const models = await db.query<{ model: string }>(PRODUCT_QUERIES.embeddedModels, [db.orgId]);
    throw new RecoverableError(
      models.length > 0
        ? `The company's product descriptions were embedded with ${models.map((m) => m.model).join(", ")}, not ${model}. ` +
            "Tell the user a company admin needs to embed them again (the step's npm run embed script)."
        : "None of the company's products has a searchable description yet. Tell the user, and suggest a company admin " +
            "runs the step's npm run embed script.",
    );
  }

  const products = rows
    .map((r) => ({ ...r, similarity: Number(r.similarity) }))
    .filter((r) => r.similarity >= threshold)
    .map((r) => ({
      name: r.name,
      category: r.category,
      list_price: Number(r.list_price),
      description: r.description,
      similarity: round(r.similarity),
    }));

  return products.length === 0
    ? { products: [], abstained: true, message: NO_PRODUCT_MESSAGE, model, threshold }
    : { products, abstained: false, message: null, model, threshold };
}
