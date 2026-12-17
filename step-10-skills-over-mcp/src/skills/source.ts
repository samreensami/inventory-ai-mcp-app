// The skills this server offers, through the Skills over MCP extension
// (io.modelcontextprotocol/skills, SEP-2640).
//
// The SDK's SkillsExtension does the protocol work: it declares the
// capability, answers skills/list and skills/get, serves every skill file
// through resources/read, and returns -32602 for a URI it doesn't serve.
// What it can't decide for us is WHICH skills a caller may see and how the
// answers may be cached, so we give it our own SkillSource:
//
//   * Every method resolves the tenant from the verified token first. Today
//     the only skill is shared, but step 10's company-playbook skill is built
//     per company from that same context, never from a URI or other input.
//   * Every answer is cacheScope "private" with ttlMs 0. A server has ONE
//     skills extension, so one cache hint covers every skill it serves; as
//     soon as one skill depends on the caller, none may sit in a shared cache.
//
// The shared skill's files are bundled into the Worker as text. Their entry
// (digests, sizes, frontmatter) is computed once per Worker instance from those
// bundled bytes: it is code, the same for every company, not data kept between
// requests. Any edit to a file changes its digest, which is how a client sees
// new content and asks the user to approve the skill again (the extension has
// no version field; metadata.version in SKILL.md is for people).
import type { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, skillEntry, type Skill, type SkillSource } from "@modelcontextprotocol/server/ext/skills";
import { requireTenant } from "../tenant/context";
import monthlySalesReviewSkill from "./monthly-sales-review/SKILL.md?raw";
import monthlySalesReviewWidgets from "./monthly-sales-review/references/widgets.md?raw";

/** Every skill URI starts with this: skill://stockroom/<skill>/<file>. */
export const SKILL_PREFIX = "stockroom";
const BASE_URI = "skill://";

/** One skill's files, keyed by path under the skill's folder. */
type SkillFolder = Readonly<Record<string, string>>;

/** The skills every company gets, the same bytes for all. */
export const SHARED_SKILLS: Readonly<Record<string, SkillFolder>> = {
  "monthly-sales-review": {
    "SKILL.md": monthlySalesReviewSkill,
    "references/widgets.md": monthlySalesReviewWidgets,
  },
};

/** skill://stockroom/<skill>/SKILL.md */
export function skillUri(name: string, file = "SKILL.md"): string {
  return `${BASE_URI}${SKILL_PREFIX}/${name}/${file}`;
}

// Built on first use, then reused: the files are part of the code, so the
// entries can only change with a new deploy.
let sharedEntries: Promise<Skill[]> | undefined;
function getSharedEntries(): Promise<Skill[]> {
  sharedEntries ??= Promise.all(
    Object.entries(SHARED_SKILLS).map(([name, files]) => skillEntry(`${SKILL_PREFIX}/${name}`, files, { baseUri: BASE_URI })),
  );
  return sharedEntries;
}

/** The file served at `uri`, if `uri` is one of the shared skills' files. */
function sharedFile(uri: string): string | undefined {
  for (const [name, files] of Object.entries(SHARED_SKILLS)) {
    for (const [path, text] of Object.entries(files)) {
      if (skillUri(name, path) === uri) return text;
    }
  }
  return undefined;
}

const source: SkillSource = {
  async list(_params, ctx) {
    requireTenant(ctx);
    // A handful of skills: one page, no cursor.
    return { skills: await getSharedEntries() };
  },

  async get(uri, ctx) {
    requireTenant(ctx);
    return (await getSharedEntries()).find((skill) => skill.uri === uri);
  },

  async read(uri, ctx) {
    requireTenant(ctx);
    const text = sharedFile(uri);
    return text === undefined ? undefined : { text, mimeType: "text/markdown" };
  },
};

/**
 * One extension object for every request's server: it holds no request data,
 * only the source above, which reads the caller from each request's ctx.
 */
const skills = new SkillsExtension({
  source,
  baseUri: BASE_URI,
  cacheHint: { ttlMs: 0, cacheScope: "private" },
});

/** Serves the skills on one request's server. Must run before the server connects. */
export function registerSkills(server: McpServer): void {
  skills.attach(server);
}
