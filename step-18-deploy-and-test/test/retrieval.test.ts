import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import { testEmbedder } from "../src/search/embed";
import { type Answer, belowMinimum, questionSetSchema, scoreAnswers } from "../src/search/retrieval-eval";
import type { DocumentToStore } from "../src/search/store";
import { replacePolicyDocument } from "../src/search/store";
import { type TestUser, callTool, createUser, tokenFor } from "./helpers";
import { ownerSql } from "./owner-db";

// Step 8, instruction 7: the retrieval question set in CI. Both companies'
// policies are loaded with the test embedder (no network), then every
// question in evals/retrieval.json is asked through the real
// search_sales_policy tool, AS ITS COMPANY: the shared one through row-level
// security in the shared tables, Northwind in its own database. The build
// fails if found-in-the-top-three or correct abstentions drop below the
// minimums in the file.
//
// This proves the wiring (the right company, the citations, the threshold),
// not the real model's quality: npm run eval:retrieval measures that.

const testEnv = env as unknown as { TEST_RETRIEVAL: unknown; TEST_POLICIES: Record<string, DocumentToStore[]> };
const set = questionSetSchema.parse(testEnv.TEST_RETRIEVAL);
const NORTHWIND = "HYPERDRIVE_TENANT_NORTHWIND";

const tokens = new Map<string, string>();

async function companyWithPolicies(name: string, slug: string, enterprise: boolean): Promise<void> {
  let user: TestUser = await createUser(name);
  if (enterprise) {
    await ownerSql(`UPDATE tenants SET tier = 'enterprise', database_binding = $2 WHERE org_id = $1`, [user.orgId, NORTHWIND]);
    user = { ...user, databaseBinding: NORTHWIND };
  }
  const embedder = testEmbedder();
  for (const doc of testEnv.TEST_POLICIES[slug]!) {
    const vectors = await embedder.embed(doc.passages.map((p) => p.content));
    await forTenant(user, (db) => replacePolicyDocument(db, doc, { model: embedder.model, vectors }, user.userId));
  }
  tokens.set(slug, await tokenFor(user));
}

let answers: Map<string, Answer>;

beforeAll(async () => {
  await companyWithPolicies("Retrieval shared", "shared-company", false);
  await companyWithPolicies("Retrieval Northwind", "northwind", true);
  answers = new Map();
  for (const q of set.questions) {
    const body = await callTool(tokens.get(q.company)!, "search_sales_policy", { question: q.question });
    expect(body.result?.isError, `${q.id}: ${body.result?.content?.[0]?.text}`).toBeFalsy();
    answers.set(q.id, body.result!.structuredContent as unknown as Answer);
  }
  // Two companies and twelve tool calls: more than the default 10 s when the
  // whole suite runs at once (CI machines are slower still).
}, 60_000);

describe("the retrieval question set (evals/retrieval.json)", () => {
  it("has six questions per company, one of them off-topic, and the same first question for both", () => {
    for (const company of ["shared-company", "northwind"]) {
      const mine = set.questions.filter((q) => q.company === company);
      expect(mine).toHaveLength(6);
      expect(mine.filter((q) => q.expect === "abstain")).toHaveLength(1);
    }
    expect(set.questions.find((q) => q.id === "s1")?.question).toBe(set.questions.find((q) => q.id === "n1")?.question);
  });

  it("expects only rules that exist, on the lines the policies have them", () => {
    for (const q of set.questions) {
      if (q.expect === "abstain") continue;
      const want = q.expect;
      const doc = testEnv.TEST_POLICIES[q.company]!.find((d) => d.documentId === want.document_id);
      expect(doc?.passages.some((p) => p.line === want.line), `${q.id} expects ${want.document_id}:${want.line}`).toBe(true);
    }
  });

  it("meets the minimums: found in the top three, and correct abstentions", () => {
    const score = scoreAnswers(set, answers);
    const failed = score.rows.filter((r) => !r.ok).map((r) => `${r.id} expected ${r.expected}, got ${r.got}`);
    expect(belowMinimum(set, score), failed.join("; ")).toEqual([]);
  });

  it("answers the same question with each company's own rule", () => {
    const shared = answers.get("s1")!.passages[0]!;
    const northwind = answers.get("n1")!.passages[0]!;
    expect([shared.document_id, shared.line]).toEqual(["discounts", 4]);
    expect([northwind.document_id, northwind.line]).toEqual(["discounts", 4]);
    // Same citation, different companies' rules: 10% for one, 5% for the other.
    const content = (a: Answer) => (a.passages[0] as unknown as { content: string }).content;
    expect(content(answers.get("s1")!)).toContain("up to 10%");
    expect(content(answers.get("n1")!)).toContain("up to 5%");
  });
});

describe("the scorer", () => {
  it("counts a hit only in the top three, and an abstention only with nothing returned", () => {
    const tiny = questionSetSchema.parse({
      about: "",
      minimum: { found_in_top_3: 1, correct_abstentions: 1 },
      questions: [
        { id: "a", company: "shared-company", question: "abc", expect: { document_id: "d", line: 4 } },
        { id: "b", company: "shared-company", question: "abc", expect: { document_id: "d", line: 5 } },
        { id: "c", company: "shared-company", question: "abc", expect: "abstain" },
      ],
    });
    const p = (line: number) => ({ document_id: "d", line, similarity: 0.9 });
    const score = scoreAnswers(
      tiny,
      new Map([
        ["a", { passages: [p(1), p(2), p(4)] }],
        ["b", { passages: [p(1), p(2), p(3), p(5)] }],
        ["c", { passages: [p(1)] }],
      ]),
    );
    expect([score.found_in_top_3, score.correct_abstentions]).toEqual([1, 0]);
    expect(belowMinimum(tiny, score)).toEqual(["correct abstentions: 0/1, the minimum is 1"]);
  });
});
