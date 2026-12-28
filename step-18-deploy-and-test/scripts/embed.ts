// npm run embed -- --org <company id> --policies <folder> [--env-file <file>] [--embedder test]
//
// Loads one company's sales policies (policies/<folder>/) and embeds them,
// then embeds the company's product descriptions:
//
//   1. Reads documents.json and keeps only the documents that count.
//   2. Splits each into one passage per rule (src/search/split.ts).
//   3. Embeds the passages with bge-m3 through the Workers AI REST API
//      (scripts/embeddings-rest.ts), before touching the database.
//   4. In ONE transaction, as the connector role with the company set, so
//      row-level security checks every write: replaces each document and its
//      passages, removes documents the folder no longer has, and embeds each
//      product description.
//
// Which database: --env-file, as for the other scripts. .dev.vars (your shared
// dev branch) by default; .dev.vars.step-18-staging for staging; .dev.vars.step-18
// for production. Northwind's policies go only to Northwind's own files
// (.dev.vars.tenant-northwind, or the same with -staging or -dev). It prints counts only: never a URL, a
// token or a password.
//
// Run it again whenever a policy changes, or the model changes: every
// company's rows must be embedded by the model its searches use.
import pg from "pg";
import type { TenantDb } from "../src/db/tenant.ts";
import { productsToEmbed, removeOtherDocuments, replacePolicyDocument, saveProductEmbeddings } from "../src/search/store.ts";
import { scriptEmbedder } from "./embeddings-rest.ts";
import { flag, readEnvFile } from "./env-file.ts";
import { readPolicyFolder } from "./policy-files.ts";

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const org = flag(process.argv, "--org");
const slug = flag(process.argv, "--policies");
const envFile = flag(process.argv, "--env-file") ?? ".dev.vars";
// Better Auth's IDs are letters, digits, - and _.
if (!org || !/^[A-Za-z0-9_-]{1,64}$/.test(org)) fail("Pass the company's ID: --org <id> (from the organization table in D1).");
if (org === "demo-company") fail("That is the demo company; pass a real company's ID.");
if (!slug) fail("Pass the policy folder: --policies shared-company or --policies northwind.");

// A company's policies go to the database its data lives in, and only there.
const tenantFile = /^\.dev\.vars\.tenant-([a-z0-9]+)(-dev|-staging)?$/.exec(envFile)?.[1];
if (tenantFile ? tenantFile !== slug : slug === "northwind") {
  fail(`--policies ${slug} doesn't belong in ${envFile}. Northwind's go to .dev.vars.tenant-northwind[-staging|-dev]; the shared company's to .dev.vars or .dev.vars.step-18[-staging].`);
}

const connectorUrl = readEnvFile(envFile).CONNECTOR_DATABASE_URL;
if (!connectorUrl) fail(`CONNECTOR_DATABASE_URL is missing from ${envFile}. Run: npm run db:connector-password -- --env-file ${envFile}`);
if (new URL(connectorUrl).username !== "stockroom_connector") fail("CONNECTOR_DATABASE_URL must use the stockroom_connector role, so row-level security checks the writes.");

const folder = readPolicyFolder(slug);
const embedder = scriptEmbedder(flag(process.argv, "--embedder"));
console.log(`Policies in policies/${slug}: ${folder.documents.length} document(s) count, ${folder.skipped.length} don't.`);
for (const file of folder.skipped) console.log(`  not loaded (listed as not counting): ${file}`);

// Embed every passage first, so no database connection waits on the network.
const allPassages = folder.documents.flatMap((d) => d.passages.map((p) => p.content));
const vectors = await embedder.embed(allPassages);
console.log(`Embedded ${vectors.length} passage(s) with ${embedder.model}.`);

const client = new pg.Client({ connectionString: connectorUrl });
client.on("error", (error) => console.error(`Database connection error: ${error.message}`));
try {
  await client.connect();
  await client.query("BEGIN");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [org]);
  const db: TenantDb = { orgId: org, query: async (sql, params = []) => (await client.query(sql, params)).rows };

  // A company with no products here is almost always the wrong --org or the
  // wrong database (each company's data lives in one place).
  const [{ products }] = (await db.query<{ products: number }>("SELECT count(*)::int AS products FROM products WHERE org_id = $1", [org])) as [
    { products: number },
  ];
  if (products === 0) throw new Error(`Company ${org} has no products in the database in ${envFile}. Check --org and --env-file (and run npm run db:seed first).`);

  let at = 0;
  for (const doc of folder.documents) {
    const mine = vectors.slice(at, at + doc.passages.length);
    at += doc.passages.length;
    const version = await replacePolicyDocument(db, doc, { model: embedder.model, vectors: mine }, "loader");
    console.log(`  ${doc.documentId}: ${doc.passages.length} passage(s), version ${version}`);
  }
  const removed = await removeOtherDocuments(db, folder.documents.map((d) => d.documentId));
  for (const id of removed) console.log(`  removed ${id} (no longer in documents.json)`);

  const toEmbed = await productsToEmbed(db);
  const saved =
    toEmbed.length === 0
      ? 0
      : await saveProductEmbeddings(db, toEmbed, { model: embedder.model, vectors: await embedder.embed(toEmbed.map((p) => p.description)) });
  console.log(`Embedded ${saved} of ${products} product description(s).`);

  await client.query("COMMIT");
  console.log(`Done: company ${org}, ${envFile}.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  // Only the message: never the URL or the token.
  fail(`Failed, nothing was changed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await client.end().catch(() => {});
}
