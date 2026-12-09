// npm run db:migrate:all          -> every PRODUCTION tenant database
// npm run db:migrate:all -- --dev -> every DEV tenant database
//
// Runs the same numbered migrations (db/migrations) on every database that
// holds company data (TENANCY.md section 5), using each one's git-ignored
// env file:
//
//   production: .dev.vars.step-07 (the shared database) first, then each
//               .dev.vars.tenant-<slug> (an enterprise company's own project)
//   --dev:      .dev.vars (your shared dev branch) first, then each
//               .dev.vars.tenant-<slug>-dev
//
// The shared database goes first because the router reads the tenants table
// there. It stops at the first failure and says which databases are done,
// so you never have to guess which version each one is on. It prints file
// names and counts only: never a host, a URL or a password.
import { existsSync, readdirSync } from "node:fs";
import pg from "pg";
import { databaseUrl, readMigrationFiles } from "./load-env.ts";
import { runMigrations } from "./migration-runner.ts";

const dev = process.argv.includes("--dev");
const tenantFile = dev ? /^\.dev\.vars\.tenant-[a-z0-9]+-dev$/ : /^\.dev\.vars\.tenant-[a-z0-9]+$/;
const sharedFile = dev ? ".dev.vars" : ".dev.vars.step-07";

if (!existsSync(sharedFile)) {
  console.error(`${sharedFile} (the shared database) is missing.`);
  process.exit(1);
}
const files = [sharedFile, ...readdirSync(".").filter((f) => tenantFile.test(f)).sort()];
const migrations = readMigrationFiles();
const done: string[] = [];

for (const envFile of files) {
  const { url } = databaseUrl(["--env-file", envFile]);
  const client = new pg.Client({ connectionString: url });
  client.on("error", (error) => console.error(`${envFile}: connection error: ${error.message}`));
  try {
    await client.connect();
    const { applied, skipped } = await runMigrations(client, migrations, (line) => console.log(`  ${envFile}: ${line}`));
    console.log(`${envFile}: ${applied.length} applied, ${skipped.length} already applied.`);
    done.push(envFile);
  } catch (error) {
    // Only the message: pg's errors can carry connection details.
    console.error(`${envFile}: FAILED: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`Up to date: ${done.join(", ") || "none"}. Not run: ${files.slice(done.length + 1).join(", ") || "none"}.`);
    process.exitCode = 1;
    break;
  } finally {
    await client.end().catch(() => {});
  }
}
if (!process.exitCode) console.log(`All ${done.length} database(s) are up to date.`);
