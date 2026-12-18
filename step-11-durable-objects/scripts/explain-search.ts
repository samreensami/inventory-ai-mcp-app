// npm run explain:search
//
// Shows with EXPLAIN ANALYZE how Postgres runs search_sales_policy's query
// (POLICY_QUERIES.nearestPassages), at this step's size and at a much
// larger one, and whether it uses the HNSW index from migration 0009.
//
// It runs ONLY on your local test Postgres (Docker, learn-mcp-pg), in a
// throwaway database it creates and drops, so it never touches Neon. The
// vectors are random 1,024-number lists: fine for a plan, meaningless for
// answers. Run as the connector with the company set, as the Worker does, so
// row-level security is part of the plan.
import pg from "pg";
import { ITERATIVE_SCAN, POLICY_QUERIES } from "../src/search/queries.ts";
import { TEST_CONNECTOR_PASSWORD } from "../test/test-database.ts";
import { readMigrationFiles } from "./load-env.ts";
import { runMigrations } from "./migration-runner.ts";

const ADMIN_URL = process.env.TEST_PG_ADMIN_URL ?? "postgres://postgres:postgres@localhost:5432/postgres";
if (!["localhost", "127.0.0.1", "[::1]"].includes(new URL(ADMIN_URL).hostname)) {
  throw new Error("explain:search only runs on a local Postgres (TEST_PG_ADMIN_URL must be localhost).");
}
const NAME = `learn_mcp_explain_${process.pid}`;
const dbUrl = (user: string, password: string) => {
  const u = new URL(ADMIN_URL);
  u.username = user;
  u.password = password;
  u.pathname = `/${NAME}`;
  return u.toString();
};

const ORG = "explain-company";
const OTHER = "explain-neighbour";
const MODEL = "test-lexicon-v1";
const BIG = 10_000;

function randomVector(): string {
  const v = Array.from({ length: 1024 }, () => Math.random() * 2 - 1);
  return `[${v.map((n) => n.toFixed(5)).join(",")}]`;
}

async function withClient<T>(url: string, work: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: url });
  c.on("error", (e) => console.error(`connection error: ${e.message}`));
  await c.connect();
  try {
    return await work(c);
  } finally {
    await c.end().catch(() => {});
  }
}

/** Adds `perCompany` passages for our company and as many for a neighbour, in one document each. */
async function addPassages(owner: pg.Client, perCompany: number, from: number): Promise<void> {
  for (const org of [ORG, OTHER]) {
    await owner.query(
      `INSERT INTO policy_documents (org_id, document_id, title, updated_by) VALUES ($1, 'big', 'Big', 'explain') ON CONFLICT DO NOTHING`,
      [org],
    );
    for (let i = 0; i < perCompany; i += 500) {
      const lines = Array.from({ length: Math.min(500, perCompany - i) }, (_, k) => from + i + k + 1);
      await owner.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model, embedded_md5)
         SELECT $1, 'big', l, 'Rule ' || l, v::vector, $2, md5('Rule ' || l)
         FROM unnest($3::int[], $4::text[]) AS t(l, v)`,
        [org, MODEL, lines, lines.map(randomVector)],
      );
    }
  }
  await owner.query("ANALYZE policy_passages");
}

async function explain(label: string): Promise<void> {
  const plan = await withClient(dbUrl("stockroom_connector", TEST_CONNECTOR_PASSWORD), async (c) => {
    await c.query("BEGIN READ ONLY");
    await c.query("SELECT set_config('app.tenant_id', $1, true)", [ORG]);
    await c.query(ITERATIVE_SCAN); // as the Worker does (src/search/queries.ts)
    const rows = (await c.query<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, COSTS OFF, BUFFERS OFF) ${POLICY_QUERIES.nearestPassages}`, [ORG, randomVector(), MODEL, 3])).rows;
    await c.query("ROLLBACK");
    return rows.map((r) => r["QUERY PLAN"]);
  });
  const usesIndex = plan.some((l) => l.includes("policy_passages_embedding_idx"));
  console.log(`\n=== ${label}: ${usesIndex ? "uses the HNSW index" : "exact search (no vector index)"} ===`);
  // The query vector is 1,024 numbers: show its first three only.
  for (const line of plan) console.log(`  ${line.replace(/'\[([^,]+,[^,]+,[^,]+),[^\]]*\]'/g, "'[$1,...]'")}`);
}

await withClient(ADMIN_URL, (c) => c.query(`CREATE DATABASE ${NAME}`));
try {
  await withClient(dbUrl("postgres", new URL(ADMIN_URL).password), async (owner) => {
    await runMigrations(owner, readMigrationFiles());
    await owner.query(`ALTER ROLE stockroom_connector WITH PASSWORD '${TEST_CONNECTOR_PASSWORD}'`);
    await addPassages(owner, 13, 0); // this step's size: one company's 13 rules
  });
  await explain("13 passages per company (this step)");

  // A bulk load: drop the HNSW index, load, then build it once (much faster
  // than updating it row by row), with the same definition as migration 0009.
  await withClient(dbUrl("postgres", new URL(ADMIN_URL).password), async (owner) => {
    const [{ def }] = (await owner.query<{ def: string }>("SELECT pg_get_indexdef('policy_passages_embedding_idx'::regclass) AS def")).rows as [{ def: string }];
    await owner.query("DROP INDEX policy_passages_embedding_idx");
    console.log(`\nLoading ${BIG.toLocaleString()} random passages per company ...`);
    await addPassages(owner, BIG - 13, 13);
    console.log("Building the HNSW index ...");
    const started = Date.now();
    await owner.query("SET maintenance_work_mem = '256MB'");
    await owner.query(def);
    await owner.query("ANALYZE policy_passages");
    console.log(`Built in ${((Date.now() - started) / 1000).toFixed(1)} s.`);
  });
  await explain(`${BIG.toLocaleString()} passages per company, ${(2 * BIG).toLocaleString()} in the table`);

  // What a passage costs to store: the table with its TOAST (where the
  // 4 KB vectors live) and its other indexes, and the HNSW index on its own.
  await withClient(dbUrl("postgres", new URL(ADMIN_URL).password), async (owner) => {
    const [size] = (
      await owner.query<{ passages: number; table_bytes: string; hnsw_bytes: string }>(
        `SELECT (SELECT count(*)::int FROM policy_passages) AS passages,
                pg_table_size('policy_passages') + pg_indexes_size('policy_passages')
                  - pg_relation_size('policy_passages_embedding_idx') AS table_bytes,
                pg_relation_size('policy_passages_embedding_idx') AS hnsw_bytes`,
      )
    ).rows;
    const per = (bytes: string) => Number(bytes) / size!.passages;
    const mb = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;
    console.log(`\nStorage for ${size!.passages.toLocaleString()} passages:`);
    console.log(`  table, TOAST and other indexes: ${mb(Number(size!.table_bytes))} (${per(size!.table_bytes).toFixed(0)} bytes a passage)`);
    console.log(`  HNSW index:                     ${mb(Number(size!.hnsw_bytes))} (${per(size!.hnsw_bytes).toFixed(0)} bytes a passage)`);
    console.log(`  per 1,000 passages:             ${mb((per(size!.table_bytes) + per(size!.hnsw_bytes)) * 1000)}`);
  });
} finally {
  await withClient(ADMIN_URL, (c) => c.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`));
}
