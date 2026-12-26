import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { env } from "cloudflare:workers";

// Gives the tests' D1 the same tables as the real one. Already-applied
// migrations are skipped, so running this before every test file is cheap.
const testEnv = env as unknown as { AUTH_DB: D1Database; TEST_MIGRATIONS: D1Migration[] };
await applyD1Migrations(testEnv.AUTH_DB, testEnv.TEST_MIGRATIONS);
