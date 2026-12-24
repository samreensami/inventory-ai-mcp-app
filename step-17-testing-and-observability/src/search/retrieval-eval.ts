// Scoring the retrieval question set (evals/retrieval.json, book lesson 19.15).
// Shared by the CI test (test/retrieval.test.ts, test embedder, through the
// real tool) and npm run eval:retrieval (bge-m3, on your machine), so both
// count the same way. No Worker or Node API here.
import { z } from "zod";

export const questionSetSchema = z.object({
  about: z.string(),
  minimum: z.object({ found_in_top_3: z.number().int().min(0), correct_abstentions: z.number().int().min(0) }),
  questions: z
    .array(
      z.strictObject({
        id: z.string(),
        company: z.enum(["shared-company", "northwind"]),
        question: z.string().min(3).max(500),
        expect: z.union([z.literal("abstain"), z.strictObject({ document_id: z.string(), line: z.number().int().min(1) })]),
      }),
    )
    .min(1),
});
export type QuestionSet = z.infer<typeof questionSetSchema>;
export type Question = QuestionSet["questions"][number];

/** What one search returned, after the threshold: the passages it kept, or none (it abstained). */
export interface Answer {
  passages: { document_id: string; line: number; similarity: number }[];
}

export interface QuestionScore {
  id: string;
  company: string;
  expected: string;
  got: string;
  ok: boolean;
}

export interface Score {
  found_in_top_3: number;
  answerable: number;
  correct_abstentions: number;
  off_topic: number;
  rows: QuestionScore[];
}

const cite = (p: { document_id: string; line: number }) => `${p.document_id}:${p.line}`;

/**
 * Found in the top three: the expected rule is among what came back.
 * Correct abstention: an off-topic question got nothing back.
 * (An answerable question that abstains counts as not found.)
 */
export function scoreAnswers(set: QuestionSet, answers: Map<string, Answer>): Score {
  const rows = set.questions.map((q): QuestionScore => {
    const passages = answers.get(q.id)?.passages ?? [];
    const got = passages.length === 0 ? "abstain" : passages.map(cite).join(" ");
    if (q.expect === "abstain") return { id: q.id, company: q.company, expected: "abstain", got, ok: passages.length === 0 };
    const want = cite(q.expect);
    return { id: q.id, company: q.company, expected: want, got, ok: passages.slice(0, 3).some((p) => cite(p) === want) };
  });
  const answerable = set.questions.filter((q) => q.expect !== "abstain").map((q) => q.id);
  return {
    found_in_top_3: rows.filter((r) => r.ok && answerable.includes(r.id)).length,
    answerable: answerable.length,
    correct_abstentions: rows.filter((r) => r.ok && !answerable.includes(r.id)).length,
    off_topic: rows.length - answerable.length,
    rows,
  };
}

/** The reasons a score is below the set's minimums, or none. */
export function belowMinimum(set: QuestionSet, score: Score): string[] {
  const reasons: string[] = [];
  if (score.found_in_top_3 < set.minimum.found_in_top_3) {
    reasons.push(`found in the top three: ${score.found_in_top_3}/${score.answerable}, the minimum is ${set.minimum.found_in_top_3}`);
  }
  if (score.correct_abstentions < set.minimum.correct_abstentions) {
    reasons.push(`correct abstentions: ${score.correct_abstentions}/${score.off_topic}, the minimum is ${set.minimum.correct_abstentions}`);
  }
  return reasons;
}

/** Keeps the passages at or above `threshold`: what the search tool would return. */
export function applyThreshold(answer: Answer, threshold: number): Answer {
  return { passages: answer.passages.filter((p) => p.similarity >= threshold) };
}
