import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readMigrationFiles } from "./scripts/load-env.ts";
import { testDatabase } from "./test/test-database.ts";

// Runs the tests inside the real Workers runtime (workerd, via Miniflare),
// using the same cloudflare.config.ts as `cf dev` and `cf deploy`.
export default defineConfig(async () => {
  // Better Auth's D1 schema, applied to the tests' own empty D1 in test/setup.ts.
  const migrations = await readD1Migrations("./migrations");
  // The Postgres database this run owns: test/global-setup.ts creates it,
  // migrates it and drops it at the end. Never your Neon branches.
  const { url, connectorUrl, tenant } = testDatabase();
  // The Worker's HYPERDRIVE bindings, in tests: straight to this run's
  // databases, as the connector role, exactly like `cf dev`. Set here
  // so a value in your shell or .dev.vars can never point tests at Neon.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = connectorUrl;
  // Northwind's binding goes to the run's second database, standing in for its own Neon project.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_TENANT_NORTHWIND = tenant.connectorUrl;

  return {
    plugins: [
      cloudflareTest({
        // Read cloudflare.config.ts (evaluated in mode "test").
        config: true,
        miniflare: {
          // Test-only values, so tests never depend on your .dev.vars.
          bindings: {
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-000",
            TEST_MIGRATIONS: migrations,
            // The superuser on this run's own database, for test setup only
            // (fixtures, the migration runner, and the query check that runs
            // the tools' SQL with row-level security switched off). The
            // Worker itself never uses it: it only has HYPERDRIVE.
            TEST_OWNER_DATABASE_URL: url,
            // The same, on the enterprise tier's database (Northwind's stand-in).
            TEST_OWNER_TENANT_DATABASE_URL: tenant.url,
            // The Postgres migration files, for the runner's own tests.
            // (Copied into plain objects, the JSON shape a binding must have.)
            TEST_PG_MIGRATIONS: readMigrationFiles().map((m): Record<string, string> => ({ name: m.name, sql: m.sql })),
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/setup.ts"],
    },
  };
});
