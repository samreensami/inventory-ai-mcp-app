// Embeddings: text in, 1,024 numbers per text out (book lesson 19.13, field guide F4).
//
// Two embedders with the same shape:
//   bge-m3           the real model, @cf/baai/bge-m3 on Workers AI. In the
//                    Worker through the AI binding; on your machine (npm run
//                    embed, npm run eval:retrieval) through the REST API, in
//                    scripts/embeddings-rest.ts.
//   test-lexicon-v1  NOT a model: a fixed word list hashed into 1,024 numbers.
//                    Same numbers everywhere, no network, no account. The
//                    tests and CI use it to prove retrieval is wired right
//                    (the right company, citations, the threshold). It can't
//                    show how good a real model is; the measured run does.
//
// The question and the passages MUST be embedded by the same model: each
// model puts meanings in different places, so numbers from two models can't
// be compared, even when both lists have 1,024 entries. That is why every
// stored embedding carries its model's name, and why searches read only rows
// made by the model they are using.
//
// This file uses no Worker-only API, so the Node scripts import it too.

/** The length bge-m3 makes, and the length of every vector column (vector(1024)). */
export const DIMENSIONS = 1024;

export const BGE_M3 = "@cf/baai/bge-m3";
export const TEST_LEXICON = "test-lexicon-v1";
export type EmbeddingModel = typeof BGE_M3 | typeof TEST_LEXICON;

/**
 * The lowest similarity (1 - cosine distance) a search accepts, per model.
 * Below it the search abstains. The test embedder's is the book's 0.3. bge-m3
 * starts at 0.5 and is tuned from the question set (npm run eval:retrieval).
 */
export const THRESHOLDS: Record<EmbeddingModel, number> = {
  [BGE_M3]: 0.5,
  [TEST_LEXICON]: 0.3,
};

export interface Embedder {
  readonly model: EmbeddingModel;
  /** One vector per text, in the same order, each exactly DIMENSIONS numbers. */
  embed(texts: string[]): Promise<number[][]>;
}

/** The most texts sent in one request, so one call can't run up a big bill. */
export const MAX_TEXTS_PER_CALL = 100;

/**
 * Checks what an embeddings API returned and fails loudly unless it is one
 * vector of exactly 1,024 finite numbers per text. Cloudflare's model page
 * doesn't state bge-m3's dimensions, so we check instead of trusting.
 */
export function checkVectors(result: unknown, expected: number, source: string): number[][] {
  const data = (result as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== expected) {
    throw new Error(`${source} returned ${Array.isArray(data) ? data.length : "no"} embeddings for ${expected} texts.`);
  }
  return data.map((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== DIMENSIONS) {
      throw new Error(`${source}: embedding ${i} has ${Array.isArray(vector) ? vector.length : "no"} numbers, not ${DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`${source}: embedding ${i} contains something that isn't a finite number.`);
    }
    return vector as number[];
  });
}

function checkTexts(texts: string[]): void {
  if (texts.length === 0) throw new Error("Nothing to embed.");
  if (texts.length > MAX_TEXTS_PER_CALL) throw new Error(`At most ${MAX_TEXTS_PER_CALL} texts per call, not ${texts.length}.`);
  if (texts.some((t) => t.trim() === "")) throw new Error("Can't embed an empty text.");
}

/** bge-m3 through the Worker's AI binding. */
export function workersAiEmbedder(ai: Ai): Embedder {
  return {
    model: BGE_M3,
    async embed(texts) {
      checkTexts(texts);
      const result = await ai.run(BGE_M3, { text: texts });
      return checkVectors(result, texts.length, "Workers AI (bge-m3)");
    },
  };
}

/** What the Worker needs to pick an embedder. EMBEDDINGS is set to "test" only by vitest.config.ts. */
export interface EmbeddingEnv {
  AI: Ai;
  EMBEDDINGS?: string;
}

/** The Worker's embedder: the test one only when the test config asks for it, bge-m3 otherwise. */
export function embedderFor(env: EmbeddingEnv): Embedder {
  return env.EMBEDDINGS === "test" ? testEmbedder() : workersAiEmbedder(env.AI);
}

// ---------------------------------------------------------------------------
// The test embedder (test-lexicon-v1)
// ---------------------------------------------------------------------------

// Words that say nothing about meaning, left out so they don't pull every
// text towards every other.
const STOP_WORDS = new Set(
  (
    "a an and are as at be been but by can could do does for from had has have how i if in into is it its may " +
    "me might must my no not of on or our shall should so than that the their them then there these they this " +
    "to was we were what when where which who will with would you your us any all"
  ).split(" "),
);

// A small fixed list of words that mean the same thing, each mapped to one
// idea, so the test embedder puts them together the way a real model would.
// Short on purpose: it only has to cover the bootcamp's policies and questions.
const LEXICON: Record<string, string> = {
  po: "purchase-order",
  discount: "discount",
  discounts: "discount",
  reduction: "discount",
  markdown: "discount",
  off: "discount",
  percent: "percent",
  "%": "percent",
  return: "return",
  returns: "return",
  returned: "return",
  refund: "return",
  refunds: "return",
  exchange: "return",
  back: "return",
  report: "report",
  reported: "report",
  tell: "report",
  notify: "report",
  charge: "charge",
  charged: "charge",
  interest: "charge",
  fee: "charge",
  fees: "charge",
  credit: "credit",
  owe: "credit",
  pay: "payment",
  paid: "payment",
  payment: "payment",
  payments: "payment",
  invoice: "invoice",
  invoices: "invoice",
  bill: "invoice",
  late: "late",
  overdue: "late",
  day: "day",
  days: "day",
  new: "new",
  first: "new",
  manager: "manager",
  approval: "approve",
  approve: "approve",
  approved: "approve",
  approves: "approve",
  opened: "opened",
  open: "opened",
  unsealed: "opened",
  damaged: "damaged",
  broken: "damaged",
  customer: "customer",
  customers: "customer",
  buyer: "customer",
  client: "customer",
  order: "order",
  orders: "order",
  bulk: "bulk",
  large: "bulk",
  big: "bulk",
  wholesale: "bulk",
  limit: "limit",
  maximum: "limit",
  max: "limit",
  most: "limit",
  oil: "oil",
  cooking: "cooking",
  fry: "cooking",
  frying: "cooking",
  rice: "rice",
  biryani: "rice",
  flour: "flour",
  atta: "flour",
  roti: "flour",
  chapati: "flour",
  lentil: "lentil",
  lentils: "lentil",
  dal: "lentil",
  tea: "tea",
  chai: "tea",
};

/** Lower case, split into words, drop stop words, map each word to its idea. */
function ideas(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/(\d+(?:\.\d+)?)\s*%/g, "$1 %")
    .split(/[^a-z0-9%]+/)
    .filter((w) => w !== "" && !STOP_WORDS.has(w));
  return words.map((w) => LEXICON[w] ?? (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
}

/** FNV-1a: a small, fast, well-spread hash, the same in every runtime. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Each idea adds +1 or -1 to one of the 1,024 positions it hashes to, so texts
 * that share ideas point in similar directions. Numbers (amounts, days) become
 * one idea, "number", as in the book: the test embedder can't tell $400 from
 * $4,000, and neither can a real model, reliably.
 */
function testVector(text: string): number[] {
  const v: number[] = Array.from({ length: DIMENSIONS }, () => 0);
  for (const idea of ideas(text)) {
    const word = /^\d/.test(idea) ? "number" : idea;
    const h = hash(word);
    v[h % DIMENSIONS]! += h & 0x80000000 ? -1 : 1;
  }
  // A text of only stop words would be all zeros, which has no direction:
  // give it a small one of its own, so cosine distance is always defined.
  if (!v.some((n) => n !== 0)) v[hash(text) % DIMENSIONS] = 1;
  return v;
}

export function testEmbedder(): Embedder {
  return {
    model: TEST_LEXICON,
    async embed(texts) {
      checkTexts(texts);
      return texts.map(testVector);
    },
  };
}

/** A vector as pgvector reads it from a parameter: "[0.1,0.2,...]". */
export function toSqlVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
