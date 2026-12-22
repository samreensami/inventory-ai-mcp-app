/// <reference types="vite/client" />
// (Vite's types, for import.meta.glob below.)
import { describe, expect, it } from "vitest";

// "Tools can't tell which database they use" (TENANCY.md section 5) only
// holds if no tool or query module can open a connection of its own. Only
// src/db/tenant.ts may: everything else goes through forTenant(). Vite reads
// the source files at build time, so this works inside the Workers runtime.

const sources = import.meta.glob(["../../src/tools/*.ts", "../../src/sales/*.ts", "../../src/company/*.ts",
  // Step 12: the import modules, except the consumer, which (like src/index.ts) resolves the tenant from the envelope.
  "../../src/imports/*.ts", "!../../src/imports/consumer.ts",
  // Step 13: the report modules, except the Workflow, which (like the consumer) resolves the tenant from the envelope.
  "../../src/reports/*.ts", "!../../src/reports/workflow.ts",
  // Step 15: the event modules, except the consumer, which (like the others) resolves the tenant from the envelope.
  "../../src/events/*.ts", "!../../src/events/consumer.ts"], {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

const FORBIDDEN: [what: string, pattern: RegExp][] = [
  ["the pg driver", /from\s+["']pg["']/],
  ["the connection module", /from\s+["']\.\.\/db\/client["']/],
  ["withConnection", /\bwithConnection\b/],
  ["a Hyperdrive binding", /\bHYPERDRIVE\w*/],
  ["the company's database binding", /\bdatabaseBinding\b/],
  ["the tier", /\.tier\b/],
  // Step 11: tools reach a Durable Object only through userStateFor() (src/state/client.ts),
  // which names it from the verified company and user, never from input.
  ["a Durable Object name or namespace", /\b(getByName|idFromName|idFromString|newUniqueId)\b|exports\.UserState/],
];

describe("tools and queries never pick a database themselves", () => {
  it("finds the tool and query modules", () => {
    expect(Object.keys(sources).length).toBeGreaterThanOrEqual(17);
  });

  for (const [file, text] of Object.entries(sources)) {
    it(`${file.replace("../../", "")} reaches data only through forTenant()`, () => {
      for (const [what, pattern] of FORBIDDEN) expect(pattern.test(text), `${file} uses ${what}`).toBe(false);
    });
  }
});
