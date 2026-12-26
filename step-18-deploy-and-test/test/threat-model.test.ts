/// <reference types="vite/client" />
// (Vite's types, for import.meta.glob below.)
import { describe, expect, it } from "vitest";

// Step 16, instruction 7: SECURITY.md says which test proves each fix. This
// checks that the document is telling the truth: every risk, cross-tenant
// attack and stale-authority case names at least one test, and each test it
// quotes really exists in the file it links to. Rename or delete a test and
// this fails until SECURITY.md is updated too.

const raw = (files: Record<string, unknown>) => files as Record<string, string>;
const [doc] = Object.values(raw(import.meta.glob("../SECURITY.md", { query: "?raw", import: "default", eager: true })));
const tests = raw(import.meta.glob(["./**/*.test.ts"], { query: "?raw", import: "default", eager: true }));

/** The last cell of the last table row that starts with this ID: the tests. */
function proofFor(id: string): string {
  const rows = doc!.split(/\r?\n/).filter((line) => line.startsWith(`| **${id}** |`));
  return rows.at(-1)?.split(" | ").at(-1) ?? "";
}

/** Every quoted test name, with the file of the link before it. */
function quoted(cell: string): { file: string; name: string }[] {
  const found: { file: string; name: string }[] = [];
  let file = "";
  for (const [, link, name] of cell.matchAll(/\]\((test\/[^)#]+)\)|"([^"]+)"/g)) {
    if (link) file = link;
    else if (name) found.push({ file, name });
  }
  return found;
}

const IDS = [
  ...Array.from({ length: 15 }, (_, i) => `R${i + 1}`),
  ...Array.from({ length: 8 }, (_, i) => `T${i + 1}`),
  ...Array.from({ length: 9 }, (_, i) => `S${i + 1}`),
];

describe("every threat in SECURITY.md has a test that exists", () => {
  for (const id of IDS) {
    it(id, () => {
      const proofs = quoted(proofFor(id));
      expect(proofs.length, `${id} names no test`).toBeGreaterThan(0);
      for (const { file, name } of proofs) {
        const source = tests[file.replace(/^test\//, "./")];
        expect(source, `${id} links to ${file}, which doesn't exist`).toBeDefined();
        expect(source!.includes(name), `${id} quotes "${name}", which isn't in ${file}`).toBe(true);
      }
    });
  }
});
