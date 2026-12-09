import { env } from "cloudflare:workers";
import pg from "pg";
import type { TenantDb } from "../src/db/tenant";

// Test-only database access, NEVER used by the Worker.
//
// TEST_OWNER_DATABASE_URL is this run's own local database as the superuser,
// which (like Neon's owner role) skips row-level security. The tests use it
// to load fixtures and to look at the database from outside the policies.

const testEnv = env as unknown as { TEST_OWNER_DATABASE_URL: string };

async function connect(connectionString: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString });
  client.on("error", (error) => console.error("test database connection error:", error.message));
  await client.connect();
  return client;
}

/** Runs `work` as the superuser (no row-level security). */
export async function withOwner<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(testEnv.TEST_OWNER_DATABASE_URL);
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/** Runs SQL as the superuser and returns the rows. */
export async function ownerSql<T extends Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
  return withOwner(async (client) => (await client.query<T>(text, params)).rows);
}

/**
 * Runs `work` as the Worker's own role (stockroom_connector, through the
 * HYPERDRIVE binding) but WITHOUT forTenant: no transaction, no company set.
 * This is what a query outside forTenant() would see.
 */
export async function withConnectorNoTenant<T>(work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = await connect(env.HYPERDRIVE.connectionString);
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * The query check: gives a sales function a TenantDb for `orgId` that runs
 * as the superuser, so row-level security does NOT filter anything. Only the
 * query's own `org_id = $1` keeps other companies out. Everything is rolled
 * back afterwards, so even create_order leaves no trace.
 */
export async function withoutRowLevelSecurity<T>(orgId: string, work: (db: TenantDb) => Promise<T>): Promise<T> {
  return withOwner(async (client) => {
    await client.query("BEGIN");
    try {
      return await work({ orgId, query: async (sql, params = []) => (await client.query(sql, params)).rows });
    } finally {
      await client.query("ROLLBACK");
    }
  });
}
