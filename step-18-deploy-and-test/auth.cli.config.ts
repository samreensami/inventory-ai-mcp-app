// Used ONLY by Better Auth's CLI to write the D1 schema migration:
//   npm run auth:generate
// The CLI runs in Node, where there is no D1 binding (and the Workers platform
// proxy doesn't load inside the CLI), so we hand it an EMPTY in-memory SQLite
// database. D1 is SQLite too, so the CLI compares the plugins' tables with an
// empty database and writes the full CREATE TABLE script we apply to D1.
// The Worker never imports this file; it builds its instance in src/auth/auth.ts.
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth/create-auth";

export const auth = createAuth({
  db: new DatabaseSync(":memory:") as unknown as D1Database,
  baseURL: "http://localhost:8787",
  // Only used to build the instance; the CLI signs nothing.
  secret: "cli-only-not-a-real-secret-0000000000",
});
