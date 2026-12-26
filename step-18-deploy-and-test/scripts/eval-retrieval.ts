// npm run eval:retrieval [-- --embedder test] [--products]
//
// Runs the retrieval question set (evals/retrieval.json) with the REAL model,
// bge-m3, through the Workers AI REST API, and reports:
//   - found in the top three, and correct abstentions, at the current threshold
//   - the similarity of each expected rule and of each off-topic question's
//     closest rule, so you can see where the threshold belongs
//   - both scores at a range of thresholds, to tune THRESHOLDS in src/search/embed.ts
// It exits non-zero if either score is below the set's minimum.
//
// It embeds each company's policy files (policies/<company>/, only the
// documents that count) and compares them in memory with exact cosine
// similarity, which is what pgvector's exact search computes. So it needs no
// database and no company IDs, and it never writes anything. A few dozen
// short texts: a tiny fraction of the free daily Workers AI allowance.
//
// --products also runs the search-by-words trial (instruction 7): three
// product-code questions, by meaning (bge-m3, in memory) and by words
// (Postgres full-text search, read-only, on the demo company's products in
// your dev branch, through the connector role in .dev.vars).
//
// It prints scores and similarities only: never a token or a connection string.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { type Embedder, THRESHOLDS } from "../src/search/embed.ts";
import { type Answer, applyThreshold, belowMinimum, questionSetSchema, scoreAnswers } from "../src/search/retrieval-eval.ts";
import { scriptEmbedder } from "./embeddings-rest.ts";
import { flag, readEnvFile } from "./env-file.ts";
import { readPolicyFolder } from "./policy-files.ts";

const set = questionSetSchema.parse(JSON.parse(readFileSync(join(import.meta.dirname, "..", "evals", "retrieval.json"), "utf8")));
const embedder = scriptEmbedder(flag(process.argv, "--embedder"));
const threshold = THRESHOLDS[embedder.model];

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

const r3 = (n: number) => n.toFixed(3);

// 1. Each company's passages, embedded once.
const companies = [...new Set(set.questions.map((q) => q.company))];
const passages = new Map<string, { document_id: string; line: number; vector: number[] }[]>();
for (const company of companies) {
  const docs = readPolicyFolder(company).documents;
  const flat = docs.flatMap((d) => d.passages.map((p) => ({ document_id: d.documentId, line: p.line, content: p.content })));
  const vectors = await embedder.embed(flat.map((p) => p.content));
  passages.set(company, flat.map((p, i) => ({ document_id: p.document_id, line: p.line, vector: vectors[i]! })));
}

// 2. Each question, against ITS OWN company's passages only: the three nearest, before the threshold.
const questionVectors = await embedder.embed(set.questions.map((q) => q.question));
const raw = new Map<string, Answer>();
set.questions.forEach((q, i) => {
  const ranked = passages
    .get(q.company)!
    .map((p) => ({ document_id: p.document_id, line: p.line, similarity: cosine(questionVectors[i]!, p.vector) }))
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);
  raw.set(q.id, { passages: ranked });
});

const scoreAt = (t: number) => scoreAnswers(set, new Map([...raw].map(([id, a]) => [id, applyThreshold(a, t)])));
const score = scoreAt(threshold);

console.log(`Retrieval question set, ${embedder.model}, threshold ${threshold}\n`);
console.log("id   expected            got (top three above the threshold)         ok");
for (const row of score.rows) console.log(`${row.id.padEnd(4)} ${row.expected.padEnd(19)} ${row.got.padEnd(43)} ${row.ok ? "yes" : "NO"}`);

console.log("\nSimilarities (for tuning the threshold):");
for (const q of set.questions) {
  const top = raw.get(q.id)!.passages;
  if (q.expect === "abstain") {
    console.log(`  ${q.id} off-topic: closest rule ${r3(top[0]!.similarity)}  (must be below the threshold)`);
  } else {
    const want = q.expect;
    const hit = top.find((p) => p.document_id === want.document_id && p.line === want.line);
    console.log(`  ${q.id} expected rule: ${hit ? r3(hit.similarity) : "not in the top three"}  (closest ${r3(top[0]!.similarity)})`);
  }
}

console.log("\nAt other thresholds:");
for (let t = 0.3; t <= 0.751; t += 0.05) {
  const s = scoreAt(t);
  console.log(`  ${t.toFixed(2)}  found ${s.found_in_top_3}/${s.answerable}  abstained ${s.correct_abstentions}/${s.off_topic}`);
}

console.log(`\nAt ${threshold}: found in the top three ${score.found_in_top_3}/${score.answerable}, correct abstentions ${score.correct_abstentions}/${score.off_topic}.`);

if (process.argv.includes("--products")) await productTrial(embedder);

const reasons = belowMinimum(set, score);
if (reasons.length > 0) {
  console.error(`\nBelow the minimum: ${reasons.join("; ")}.`);
  process.exit(1);
}

/** Three product-code questions: by meaning against by words. */
async function productTrial(e: Embedder): Promise<void> {
  const QUESTIONS = [
    { query: "Canola Oil 5L", want: "Canola Oil 5L" },
    { query: "black tea 950g", want: "Black Tea 950g" },
    { query: "sella rice 10kg", want: "Sella Rice 10kg" },
  ];
  const url = readEnvFile(".dev.vars").CONNECTOR_DATABASE_URL;
  if (!url) throw new Error("CONNECTOR_DATABASE_URL is missing from .dev.vars.");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SELECT set_config('app.tenant_id', 'demo-company', true)");
    const products = (await client.query<{ name: string; description: string }>(
      "SELECT name, description FROM products WHERE org_id = 'demo-company' AND description IS NOT NULL ORDER BY name",
    )).rows;
    const vectors = await e.embed(products.map((p) => `${p.name}. ${p.description}`));
    console.log(`\nSearch by words beside search by meaning (${products.length} demo products):`);
    console.log("query              by meaning (top 3)                                    by words (top 3)");
    for (const q of QUESTIONS) {
      const [qv] = (await e.embed([q.query])) as [number[]];
      const meaning = products
        .map((p, i) => ({ name: p.name, s: cosine(qv, vectors[i]!) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 3);
      const words = (
        await client.query<{ name: string; rank: number }>(
          `SELECT name, ts_rank(to_tsvector('simple', name || ' ' || description), plainto_tsquery('simple', $2)) AS rank
           FROM products
           WHERE org_id = $1 AND to_tsvector('simple', name || ' ' || description) @@ plainto_tsquery('simple', $2)
           ORDER BY rank DESC LIMIT 3`,
          ["demo-company", q.query],
        )
      ).rows;
      const m = meaning.map((x) => `${x.name} ${r3(x.s)}`).join(", ");
      const w = words.length ? words.map((x) => x.name).join(", ") : "(no match)";
      const mark = (ok: boolean) => (ok ? "yes" : "NO");
      console.log(`${q.query.padEnd(18)} ${m.padEnd(53)} ${w}`);
      console.log(`${"".padEnd(18)} first is right: meaning ${mark(meaning[0]?.name === q.want)}, words ${mark(words[0]?.name === q.want)}`);
    }
    await client.query("ROLLBACK");
  } finally {
    await client.end();
  }
}
