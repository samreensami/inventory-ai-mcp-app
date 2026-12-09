// npm run tenant:register -- --org <company id> --tier enterprise --binding HYPERDRIVE_TENANT_NORTHWIND
// npm run tenant:register -- --org <company id> --tier shared
//   [--env-file .dev.vars.step-07]   the SHARED database to write to (default; use .dev.vars for your dev branch)
//
// Sets which database holds one company's data, in the tenants table of the
// shared database (TENANCY.md section 5). The Worker can only ever add a
// shared row for a new company; putting a company on its own database is a
// deliberate step a person takes, with the owner role, here.
//
// It refuses to:
//   * use a binding that isn't in wrangler.jsonc (the Worker would refuse it too);
//   * move a company whose data is already in another database: moving the
//     data is a separate, one-off job, and a move without it would make the
//     company's data look gone.
// It prints the company ID and tier only.
import { readFileSync } from "node:fs";
import pg from "pg";
import { flag } from "./env-file.ts";
import { databaseUrl } from "./load-env.ts";

const org = flag(process.argv, "--org");
const tier = flag(process.argv, "--tier");
const envFile = flag(process.argv, "--env-file") ?? ".dev.vars.step-07";
const binding = tier === "shared" ? "HYPERDRIVE" : flag(process.argv, "--binding");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

// Better Auth's IDs are letters, digits, - and _.
if (!org || !/^[A-Za-z0-9_-]{1,64}$/.test(org)) fail("Pass the company's ID: --org <id> (from the organization table in D1).");
if (tier !== "shared" && tier !== "enterprise") fail("Pass --tier shared or --tier enterprise.");
if (envFile.startsWith(".dev.vars.tenant-")) fail("--env-file must be the SHARED database's file, where the tenants table is read.");
if (!binding || (tier === "enterprise" && !/^HYPERDRIVE_TENANT_[A-Z0-9]+$/.test(binding))) {
  fail("An enterprise company needs --binding HYPERDRIVE_TENANT_<SLUG>.");
}
// The binding must exist in this step's wrangler.jsonc, or every request would be refused.
const wranglerConfig = readFileSync("wrangler.jsonc", "utf8");
if (!new RegExp(`"binding"\\s*:\\s*"${binding}"`).test(wranglerConfig)) {
  fail(`wrangler.jsonc has no Hyperdrive binding named ${binding}. Add it (with its config ID) first.`);
}

const { url } = databaseUrl(["--env-file", envFile]);
const client = new pg.Client({ connectionString: url });
client.on("error", (error) => console.error(`Database connection error: ${error.message}`));

try {
  await client.connect();
  await client.query("BEGIN");
  // The owner role skips row-level security, so these see every company.
  const [current] = (await client.query<{ tier: string; database_binding: string }>(
    "SELECT tier, database_binding FROM tenants WHERE org_id = $1 FOR UPDATE",
    [org],
  )).rows;
  if (current?.database_binding !== binding) {
    // Moving away from the shared database: it must hold nothing of this company's.
    const leaving = current?.database_binding ?? "HYPERDRIVE";
    if (leaving === "HYPERDRIVE" && binding !== "HYPERDRIVE") {
      const { rows } = await client.query<{ n: string }>(
        `SELECT (SELECT count(*) FROM orders WHERE org_id = $1) + (SELECT count(*) FROM customers WHERE org_id = $1)
              + (SELECT count(*) FROM staging.flat_sales WHERE org_id = $1) AS n`,
        [org],
      );
      if (Number(rows[0]?.n) > 0) {
        throw new Error("This company already has data in the shared database. Moving it to its own database is a separate job; nothing was changed.");
      }
    } else if (current) {
      throw new Error(`This company is already on ${current.tier} (${current.database_binding}). Moving it between dedicated databases is a separate job; nothing was changed.`);
    }
  }
  await client.query(
    `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, $2, $3)
     ON CONFLICT (org_id) DO UPDATE SET tier = EXCLUDED.tier, database_binding = EXCLUDED.database_binding`,
    [org, tier, binding],
  );
  await client.query("COMMIT");
  console.log(`Company ${org} is now on the ${tier} tier (${binding}), in the tenants table of the database in ${envFile}.`);
} catch (error) {
  await client.query("ROLLBACK").catch(() => {});
  console.error(`Failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
