import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readMigrationFiles } from "./scripts/load-env.ts";
import { readPolicyFolder } from "./scripts/policy-files.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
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
        // No binding reaches Cloudflare during tests (the AI binding would),
        // so tests and CI need no network and no Cloudflare login.
        remoteBindings: false,
        miniflare: {
          // Test-only values, so tests never depend on your .dev.vars.
          bindings: {
            BETTER_AUTH_URL: "http://localhost:8787",
            BETTER_AUTH_SECRET: "test-only-secret-not-used-anywhere-else-000",
            CONFIRMATION_KEY: "test-only-confirmation-key-not-used-anywhere-else",
            // The test embedder (test-lexicon-v1) instead of bge-m3: same
            // numbers every run, no network (src/search/embed.ts).
            EMBEDDINGS: "test",
            // Both companies' policies, read and split here in Node, for the
            // retrieval tests. (Copied into plain objects, as a binding needs.)
            // The retrieval question set (evals/retrieval.json), for test/retrieval.test.ts.
            TEST_RETRIEVAL: JSON.parse(readFileSync(join(import.meta.dirname, "evals", "retrieval.json"), "utf8")),
            TEST_POLICIES: JSON.parse(
              JSON.stringify(Object.fromEntries(["shared-company", "northwind"].map((slug) => [slug, readPolicyFolder(slug).documents]))),
            ),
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
      // Many tests make several real calls, and each opens database connections
      // (about 200 ms each here). With every file running at once, the default
      // of 5 seconds measured how busy the computer was, not the server.
      testTimeout: 20_000,
      // Two files at a time: each one runs its own Workers runtime, and all of
      // them share one local Postgres, so more at once only wait for each other.
      maxWorkers: 2,
    },
  };
});
