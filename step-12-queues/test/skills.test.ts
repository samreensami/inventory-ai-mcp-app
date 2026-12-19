import { beforeAll, describe, expect, it } from "vitest";
import { SHARED_SKILLS, skillUri } from "../src/skills/source";
import { type TestUser, createUser, postMcp, tokenFor } from "./helpers";

// Step 10: Skills over MCP. These check what a client sees: the extension in
// server/discover, the skill entries from skills/list and skills/get, and that
// every file it reads with resources/read matches the digest and size the entry
// published, exactly as a client verifies them before loading a skill.

let alice: TestUser;
let aliceToken: string;
let bob: TestUser; // another company
let bobToken: string;

beforeAll(async () => {
  alice = await createUser("Skills Alice");
  bob = await createUser("Skills Bob");
  aliceToken = await tokenFor(alice);
  bobToken = await tokenFor(bob);
});

interface SkillEntry {
  uri: string;
  frontmatter: { name: string; description: string; [key: string]: unknown };
  resources: { uri: string; digest: string; size: number }[] | "dynamic";
}

interface Envelope<T> {
  result?: T & { ttlMs?: number; cacheScope?: string };
  error?: { code: number; message: string };
}

async function rpc<T>(token: string | undefined, method: string, params: Record<string, unknown> = {}, name?: string) {
  const response = await postMcp(token, method, params, name);
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Envelope<T> };
}

async function sha256(text: string): Promise<{ digest: string; size: number }> {
  const bytes = new TextEncoder().encode(text);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return { digest: `sha256:${[...hash].map((b) => b.toString(16).padStart(2, "0")).join("")}`, size: bytes.byteLength };
}

const REVIEW = skillUri("monthly-sales-review");

describe("the skills extension", () => {
  it("is declared in server/discover", async () => {
    const { body } = await rpc<{ capabilities: { extensions?: Record<string, unknown>; resources?: unknown } }>(aliceToken, "server/discover");
    expect(body.result?.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
    expect(body.result?.capabilities.resources).toBeDefined();
  });

  it("answers nothing without a token", async () => {
    expect((await postMcp(undefined, "skills/list")).status).toBe(401);
  });
});

describe("skills/list", () => {
  it("lists the shared monthly-sales-review skill, privately and uncached", async () => {
    const { body } = await rpc<{ skills: SkillEntry[] }>(aliceToken, "skills/list");
    expect(body.error).toBeUndefined();
    const review = body.result?.skills.find((skill) => skill.uri === REVIEW);
    expect(review?.frontmatter.name).toBe("monthly-sales-review");
    expect(review?.frontmatter.description).toMatch(/monthly sales review/i);
    // Every answer may depend on the caller, so none may sit in a shared cache.
    expect(body.result?.cacheScope).toBe("private");
    expect(body.result?.ttlMs).toBe(0);
  });

  it("publishes a complete manifest: every bundled file, once, with its real digest and size", async () => {
    const { body } = await rpc<{ skills: SkillEntry[] }>(aliceToken, "skills/list");
    const review = body.result?.skills.find((skill) => skill.uri === REVIEW);
    if (!review || review.resources === "dynamic") throw new Error("expected a fixed manifest");
    const files = SHARED_SKILLS["monthly-sales-review"] ?? {};
    const expected = await Promise.all(
      Object.entries(files).map(async ([path, text]) => ({ uri: skillUri("monthly-sales-review", path), ...(await sha256(text)) })),
    );
    const byUri = (a: { uri: string }, b: { uri: string }) => a.uri.localeCompare(b.uri);
    expect([...review.resources].sort(byUri)).toEqual(expected.sort(byUri));
  });

  it("gives another company the same shared skill, byte for byte", async () => {
    const a = await rpc<{ skills: SkillEntry[] }>(aliceToken, "skills/list");
    const b = await rpc<{ skills: SkillEntry[] }>(bobToken, "skills/list");
    const pick = (skills?: SkillEntry[]) => skills?.find((skill) => skill.uri === REVIEW);
    expect(pick(b.body.result?.skills)).toEqual(pick(a.body.result?.skills));
  });
});

describe("skills/get", () => {
  it("returns the same entry as skills/list", async () => {
    const listed = (await rpc<{ skills: SkillEntry[] }>(aliceToken, "skills/list")).body.result?.skills.find((s) => s.uri === REVIEW);
    const { body } = await rpc<{ skill: SkillEntry }>(aliceToken, "skills/get", { uri: REVIEW });
    expect(body.result?.skill).toEqual(listed);
    expect(body.result?.cacheScope).toBe("private");
  });

  it("refuses a skill this server doesn't serve with -32602", async () => {
    const { body } = await rpc(aliceToken, "skills/get", { uri: skillUri("no-such-skill") });
    expect(body.error?.code).toBe(-32602);
  });
});

describe("reading skill files with resources/read", () => {
  it("serves each file exactly as its manifest entry says, as markdown, privately", async () => {
    const { body } = await rpc<{ skill: SkillEntry }>(aliceToken, "skills/get", { uri: REVIEW });
    const resources = body.result?.skill.resources;
    if (!resources || resources === "dynamic") throw new Error("expected a fixed manifest");
    for (const entry of resources) {
      const read = await rpc<{ contents: { uri: string; mimeType?: string; text?: string }[] }>(
        aliceToken,
        "resources/read",
        { uri: entry.uri },
        entry.uri,
      );
      const content = read.body.result?.contents[0];
      expect(content?.mimeType, entry.uri).toBe("text/markdown");
      // What a client checks before it uses a file.
      expect(await sha256(content?.text ?? ""), entry.uri).toEqual({ digest: entry.digest, size: entry.size });
      expect(read.body.result?.cacheScope, entry.uri).toBe("private");
    }
  });

  it("SKILL.md starts with the frontmatter the entry published", async () => {
    const read = await rpc<{ contents: { text?: string }[] }>(aliceToken, "resources/read", { uri: REVIEW }, REVIEW);
    const text = read.body.result?.contents[0]?.text ?? "";
    expect(text.startsWith("---\nname: monthly-sales-review\n")).toBe(true);
  });

  it("refuses a file outside the manifest with -32602", async () => {
    const uri = skillUri("monthly-sales-review", "references/not-here.md");
    const { body } = await rpc(aliceToken, "resources/read", { uri }, uri);
    expect(body.error?.code).toBe(-32602);
  });
});
