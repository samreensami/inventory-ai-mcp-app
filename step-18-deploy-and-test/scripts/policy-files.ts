// Reads one company's policy folder (policies/<slug>/) in Node: documents.json
// says which files count (book lesson 19.15), and each file is split into one
// passage per rule. Used by npm run embed, npm run eval:retrieval and
// vitest.config.ts (which hands the result to the tests as plain data).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { splitPolicy } from "../src/search/split.ts";
import type { DocumentToStore } from "../src/search/store.ts";

export const POLICIES_DIR = join(import.meta.dirname, "..", "policies");

const listSchema = z.array(
  z.strictObject({
    file: z.string().regex(/^[a-z0-9-]+\.md$/),
    document_id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/),
    counts: z.boolean(),
  }),
);

export interface PolicyFolder {
  slug: string;
  documents: DocumentToStore[];
  /** Files listed as not counting: never loaded, so no search can find them. */
  skipped: string[];
}

export function readPolicyFolder(slug: string): PolicyFolder {
  if (!/^[a-z0-9-]+$/.test(slug)) throw new Error(`"${slug}" isn't a policy folder name.`);
  const dir = join(POLICIES_DIR, slug);
  const list = listSchema.parse(JSON.parse(readFileSync(join(dir, "documents.json"), "utf8")));
  const documents: DocumentToStore[] = [];
  const skipped: string[] = [];
  for (const entry of list) {
    if (!entry.counts) {
      skipped.push(entry.file);
      continue;
    }
    const { title, passages } = splitPolicy(readFileSync(join(dir, entry.file), "utf8"));
    documents.push({ documentId: entry.document_id, title, passages });
  }
  return { slug, documents, skipped };
}
