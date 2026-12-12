// Search the company's sales policies by meaning (book lessons 19.13 to 19.15).
//
// The question's embedding arrives already made (src/search/embed.ts), so
// the database connection is never held while Workers AI works. Everything
// here runs inside forTenant(): one transaction with the company set, under
// row-level security, on the company's own database (Northwind's is its own
// Neon project). Each query also names the company itself ($1), as the
// second guard the query check tests with row-level security switched off.
import { RecoverableError, type TenantDb } from "../db/tenant";
import { type EmbeddingModel, THRESHOLDS, toSqlVector } from "./embed";
import { ITERATIVE_SCAN, POLICY_QUERIES } from "./queries";

export { POLICY_QUERIES };

/** How many passages a search returns at most: enough to show opposite rules side by side (lesson 19.14). */
export const TOP_K = 3;


export interface PolicyHit {
  document_id: string;
  title: string;
  line: number;
  content: string;
  similarity: number;
}

export interface PolicySearchResult {
  passages: PolicyHit[];
  abstained: boolean;
  /** Set when abstained: what the model should tell the user. */
  message: string | null;
  model: EmbeddingModel;
  threshold: number;
}

export const ABSTAIN_MESSAGE =
  "No policy passage is close enough to this question. Tell the user the company's sales policies don't cover it, " +
  "and suggest they ask their manager. Don't answer it from general knowledge.";

/** Rounds a similarity for display; the comparison with the threshold uses the exact value. */
const round = (n: number) => Math.round(n * 1000) / 1000;

/**
 * The nearest passages for this company, made by `model`, keeping only those
 * at or above the model's threshold. Nothing above it: abstain.
 */
export async function searchPolicies(db: TenantDb, questionVector: number[], model: EmbeddingModel): Promise<PolicySearchResult> {
  const threshold = THRESHOLDS[model];
  await db.query(ITERATIVE_SCAN);
  const rows = await db.query<{ document_id: string; title: string; line: number; content: string; similarity: number | string }>(
    POLICY_QUERIES.nearestPassages,
    [db.orgId, toSqlVector(questionVector), model, TOP_K],
  );

  if (rows.length === 0) {
    const models = await db.query<{ model: string; passages: number }>(POLICY_QUERIES.modelsInUse, [db.orgId]);
    if (models.length > 0) {
      // Numbers from two models can't be compared, so say so instead of guessing (lesson 19.16).
      throw new RecoverableError(
        `The company's policies were embedded with ${models.map((m) => m.model).join(", ")}, not ${model}, so they can't be ` +
          "searched yet. Tell the user a company admin needs to embed them again (the step's npm run embed script).",
      );
    }
    throw new RecoverableError(
      "The company has no sales policies loaded yet, so there is nothing to search. Tell the user, and suggest a company " +
        "admin adds them (the add_policy_document tool, or the step's npm run embed script).",
    );
  }

  const passages = rows
    .map((r) => ({ ...r, similarity: Number(r.similarity) }))
    .sort((x, y) => y.similarity - x.similarity)
    .filter((r) => r.similarity >= threshold)
    .map((r) => ({ document_id: r.document_id, title: r.title, line: r.line, content: r.content, similarity: round(r.similarity) }));

  return passages.length === 0
    ? { passages: [], abstained: true, message: ABSTAIN_MESSAGE, model, threshold }
    : { passages, abstained: false, message: null, model, threshold };
}
