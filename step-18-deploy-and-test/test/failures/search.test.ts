import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type TestUser, type ToolBody, callConfirmed, callTool, createUser, tokenFor } from "../helpers";
import { ownerSql } from "../owner-db";
import { seedFixture } from "../sales-fixture";
import { replaceBinding } from "./outages";

// Step 17, integration group 3: Workers AI fails. "The search is down" and
// "your policies don't cover this" are very different answers, and a model
// passes on whichever one we give it.

const text = (body: ToolBody) => body.result?.content?.[0]?.text ?? "";
const POLICY = "# Discounts\n\n1. Staff may give up to 10 percent off without asking a manager.\n";

let user: TestUser;
let token: string;
let undo: (() => void)[] = [];

beforeAll(async () => {
  user = await createUser("AI outage company");
  await seedFixture(user.orgId);
  token = await tokenFor(user);
  const saved = await callConfirmed(token, "add_policy_document", { document_id: "discounts", text: POLICY });
  expect(saved.result?.isError, text(saved)).toBeFalsy();
});

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const restore of undo) restore();
  undo = [];
  vi.restoreAllMocks();
});

/** The real bge-m3 path (not the test embedder), with this in place of Workers AI. */
function workersAi(run: () => Promise<unknown>) {
  const spy = vi.fn(run);
  undo.push(replaceBinding("EMBEDDINGS", undefined), replaceBinding("AI", { run: spy }));
  return spy;
}

const FAILURES: [string, () => Promise<unknown>][] = [
  ["doesn't answer", async () => Promise.reject(new Error("3040: Capacity temporarily exceeded, account abc123"))],
  ["answers without embeddings", async () => ({ response: "ok" })],
  ["answers with vectors of the wrong length", async () => ({ data: [[0.1, 0.2, 0.3]] })],
];

describe.each(FAILURES)("Workers AI %s", (_what, run) => {
  it.each([
    ["search_sales_policy", { question: "How much discount can I give?" }],
    ["find_products", { query: "something for tea time" }],
  ] as [string, Record<string, unknown>][])("%s says the search failed, not that nothing was found", async (tool, args) => {
    const spy = workersAi(run);
    const body = await callTool(token, tool, args);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(body.result?.isError).toBe(true);
    expect(text(body)).toContain("the embeddings service did not respond");
    expect(text(body)).not.toMatch(/abstain|don't cover|abc123/i);
    expect(body.result?.structuredContent).toBeUndefined();
  });
});

it("add_policy_document saves nothing when it can't embed, and keeps the old version", async () => {
  const stored = () => ownerSql("SELECT content FROM policy_passages WHERE org_id = $1", [user.orgId]);
  const before = await stored();
  expect(before).toHaveLength(1);
  workersAi(FAILURES[0]![1]);
  const body = await callConfirmed(token, "add_policy_document", { document_id: "discounts", text: "# Discounts\n\n1. No discounts at all.\n" });
  expect(body.result?.isError).toBe(true);
  expect(text(body)).toContain("was not saved");
  expect(await stored()).toEqual(before);
});

it("the control: with Workers AI back, the same question finds the rule", async () => {
  const body = await callTool(token, "search_sales_policy", { question: "How much discount can I give without my manager?" });
  expect(body.result?.structuredContent).toMatchObject({ abstained: false });
});
