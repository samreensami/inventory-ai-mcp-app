// Runs once per `npm test`, in Node, before any test file: creates this run's
// own Postgres database, applies every migration with the same runner as
// `npm run db:migrate`, and drops the database when the run ends.
//
// A real database, not a mock: a mock would happily "run" a misspelled
// column or a wrong JOIN. Here every query meets real Postgres.
import pg from "pg";
import { readMigrationFiles } from "../scripts/load-env.ts";
import { runMigrations } from "../scripts/migration-runner.ts";
import { TEST_CONNECTOR_PASSWORD, testDatabase } from "./test-database.ts";

async function withAdmin<T>(adminUrl: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: adminUrl });
  client.on("error", (error) => console.error("test database admin connection error:", error.message));
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end().catch(() => {});
  }
}

export default async function setup(): Promise<() => Promise<void>> {
  const { adminUrl, url, name, tenant } = testDatabase();

  try {
    await withAdmin(adminUrl, async (admin) => {
      await admin.query(`CREATE DATABASE ${name}`);
      // The enterprise tier's own database (Northwind's own Neon project, in production).
      await admin.query(`CREATE DATABASE ${tenant.name}`);
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Could not create the test database (${reason}). Is the test Postgres running? Start Docker Desktop, then: ` +
        "docker start learn-mcp-pg (see test/test-database.ts to create it the first time).",
    );
  }

  // The SAME migrations on both databases, as `npm run db:migrate:all` does.
  for (const databaseUrl of [url, tenant.url]) {
    const client = new pg.Client({ connectionString: databaseUrl });
    client.on("error", (error) => console.error("test database connection error:", error.message));
    await client.connect();
    try {
      await runMigrations(client, readMigrationFiles());
      // 0005 creates the connector role without a password; give it the
      // throwaway local one so the Worker under test can log in as it.
      // (Roles belong to the whole local server, so both databases share it.)
      await client.query(`ALTER ROLE stockroom_connector WITH PASSWORD '${TEST_CONNECTOR_PASSWORD}'`);
    } finally {
      await client.end().catch(() => {});
    }
  }

  // Teardown: drop both databases even if connections are still open.
  return async () => {
    await withAdmin(adminUrl, async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS ${tenant.name} WITH (FORCE)`);
    });
  };
}
