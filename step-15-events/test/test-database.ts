// Which Postgres the tests use. Runs in Node (vitest.config.ts and
// global-setup.ts), never in the Worker.
//
// A local Postgres in Docker, the same major version as Neon (18):
//   docker run -d --name learn-mcp-pg --restart unless-stopped -p 5432:5432 -e POSTGRES_PASSWORD=postgres pgvector/pgvector:pg18
// (from step 8 the image needs pgvector; CI uses the same one, .github/workflows/step-15.yml)
// These are throwaway test credentials for a server on your own machine, not a
// secret. Point TEST_PG_ADMIN_URL somewhere else to use another local server.

const DEFAULT_ADMIN_URL = "postgres://postgres:postgres@localhost:5432/postgres";

/** Only these hosts: a test run must never create or drop databases on a real server. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * The connector role's password on YOUR LOCAL test Postgres only. A throwaway
 * test value, like the postgres/postgres above; the real passwords are made
 * per Neon branch by scripts/connector-password.ts and never committed.
 */
export const TEST_CONNECTOR_PASSWORD = "local-test-connector-only";

export interface TestDatabase {
  /** Connects to the server's own `postgres` database, to create and drop the test one. */
  adminUrl: string;
  /** The run's own database, as the superuser: migrations, fixtures, and the query check. */
  url: string;
  /** The run's own database, as stockroom_connector: what the Worker connects as. */
  connectorUrl: string;
  name: string;
  /**
   * A second database for the enterprise tier: it stands in for Northwind's
   * own Neon project, behind the HYPERDRIVE_TENANT_NORTHWIND binding.
   */
  tenant: { url: string; connectorUrl: string; name: string };
}

export function testDatabase(): TestDatabase {
  const adminUrl = process.env.TEST_PG_ADMIN_URL ?? DEFAULT_ADMIN_URL;
  const admin = new URL(adminUrl);
  if (!LOCAL_HOSTS.has(admin.hostname)) {
    throw new Error("TEST_PG_ADMIN_URL must point at a Postgres on localhost. Tests never use a remote database.");
  }

  // One name per run, chosen once: the config and the global setup both call
  // this, in the same Node process, and must agree.
  process.env.TEST_PG_DATABASE ??= `learn_mcp_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const name = process.env.TEST_PG_DATABASE;
  // The name goes into CREATE/DROP DATABASE, which can't take a parameter,
  // so allow only a safe shape.
  if (!/^learn_mcp_test_[a-z0-9_]+$/.test(name)) throw new Error(`Unexpected test database name: ${name}`);

  const url = new URL(adminUrl);
  url.pathname = `/${name}`;
  const connector = new URL(url);
  connector.username = "stockroom_connector";
  connector.password = TEST_CONNECTOR_PASSWORD;
  const tenantUrl = new URL(url);
  tenantUrl.pathname = `/${name}_northwind`;
  const tenantConnector = new URL(connector);
  tenantConnector.pathname = tenantUrl.pathname;
  return {
    adminUrl,
    url: url.toString(),
    connectorUrl: connector.toString(),
    name,
    tenant: { url: tenantUrl.toString(), connectorUrl: tenantConnector.toString(), name: `${name}_northwind` },
  };
}
