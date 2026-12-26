// npm run db:migrate                      -> the branch in .dev.vars (your dev branch)
// npm run db:migrate -- --env-file <file> -> the branch in another git-ignored file
//
// Applies every new file in db/migrations/, in order, and records each one
// in the schema_migrations table. Safe to run again: applied files are skipped.
import pg from "pg";
import { databaseUrl, readMigrationFiles } from "./load-env.ts";
import { runMigrations } from "./migration-runner.ts";

const { url, envFile } = databaseUrl(process.argv);
const client = new pg.Client({ connectionString: url });
// A dropped connection emits "error" on the client; without a listener Node
// would crash with an unhandled error instead of reporting it.
client.on("error", (error) => console.error(`Database connection error: ${error.message}`));

try {
  await client.connect();
  console.log(`Migrating the database named in ${envFile} ...`);
  const { applied, skipped } = await runMigrations(client, readMigrationFiles(), (line) => console.log(`  ${line}`));
  console.log(`Done: ${applied.length} applied, ${skipped.length} already applied.`);
} catch (error) {
  // Print only the message: pg's error objects can carry connection details.
  console.error(`Migration failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
