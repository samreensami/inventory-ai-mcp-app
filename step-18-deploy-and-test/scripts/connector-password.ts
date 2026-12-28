// npm run db:connector-password                                 -> your dev branch (.dev.vars)
// npm run db:connector-password -- --env-file .dev.vars.step-18-staging  -> staging's shared database
//   Not for production: steps 11 to 18 share that password, so a new one breaks them all.
//
// Gives stockroom_connector (created by migration 0005) a new random password
// on the branch named by DATABASE_URL in the env file, and saves it, never
// printing it:
//
//   CONNECTOR_DATABASE_URL  the branch's connection string as the connector:
//                           same host and database as DATABASE_URL, but the
//                           connector's name and password. create-hyperdrive
//                           reads it from there.
//   CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE (with --local-dev)
//                           the same string, under the name `cf dev`
//                           reads for the HYPERDRIVE binding, so local runs
//                           connect as the connector too, never as the owner.
//
//   --local-binding HYPERDRIVE_TENANT_<SLUG>
//                           with a tenant's DEV file: also writes
//                           CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<that binding>
//                           into .dev.vars, so `npm run dev` reaches that
//                           company's dev branch as the connector.
//
// Roles and passwords belong to each Neon branch, so run it once per branch.
// Running it again replaces the password (update Hyperdrive afterwards with
// `npm run hyperdrive:create -- --env <environment> --update`).
import { randomInt } from "node:crypto";
import pg from "pg";
import { flag, readEnvFile, setEnvValues } from "./env-file.ts";

const ROLE = "stockroom_connector";

/**
 * 40 characters from letters and digits: about 238 bits, far above Neon's
 * 60-bit minimum. Letters and digits only, so the password can go into a
 * URL and a SQL string literal with no escaping surprises.
 */
function newPassword(): string {
  const sets = ["ABCDEFGHJKLMNPQRSTUVWXYZ", "abcdefghijkmnopqrstuvwxyz", "23456789"];
  const all = sets.join("");
  const chars = Array.from({ length: 40 }, () => all[randomInt(all.length)]!);
  // Neon wants mixed character classes: make sure each one appears.
  sets.forEach((set, i) => (chars[i * 7] = set[randomInt(set.length)]!));
  return chars.join("");
}

const envFile = flag(process.argv, "--env-file") ?? ".dev.vars";
const localDev = process.argv.includes("--local-dev") || envFile === ".dev.vars";
const localBinding = flag(process.argv, "--local-binding");
if (localBinding !== undefined && (!/^HYPERDRIVE_TENANT_[A-Z0-9]+$/.test(localBinding) || !/^\.dev\.vars\.tenant-[a-z0-9]+-dev$/.test(envFile))) {
  console.error("--local-binding takes HYPERDRIVE_TENANT_<SLUG>, with --env-file .dev.vars.tenant-<slug>-dev (a DEV branch, never production).");
  process.exit(1);
}
const ownerUrl = readEnvFile(envFile).DATABASE_URL;
if (!ownerUrl || ownerUrl.includes("replace-me")) {
  console.error(`DATABASE_URL (the owner's connection string) is missing from ${envFile}.`);
  process.exit(1);
}

const password = newPassword();
const client = new pg.Client({ connectionString: ownerUrl });
client.on("error", (error) => console.error(`Database connection error: ${error.message}`));

try {
  await client.connect();
  const [role] = (await client.query("SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = $1", [ROLE])).rows;
  if (!role) throw new Error(`${ROLE} doesn't exist on this branch yet. Run the migrations first.`);
  if (role.rolbypassrls || role.rolsuper) throw new Error(`${ROLE} has BYPASSRLS or SUPERUSER. Refusing to give it a password.`);

  // ALTER ROLE can't take a parameter, so the password goes in as a literal;
  // escapeLiteral quotes it safely (it is letters and digits anyway).
  await client.query(`ALTER ROLE ${ROLE} WITH PASSWORD ${client.escapeLiteral(password)}`);

  // Neon keeps recent statement texts in pg_stat_statements, and this one
  // holds the password. Clear them if the owner is allowed to.
  try {
    await client.query("SELECT pg_stat_statements_reset()");
    console.log("Cleared pg_stat_statements, which held the ALTER ROLE statement.");
  } catch {
    console.log(
      "Could not clear pg_stat_statements (no right to, or the extension isn't installed). If it is installed, the " +
        "ALTER ROLE text stays visible there to the owner role until Neon recycles it.",
    );
  }

  const connector = new URL(ownerUrl);
  connector.username = ROLE;
  connector.password = password;
  const values: Record<string, string> = { CONNECTOR_DATABASE_URL: connector.toString() };
  if (localDev) values.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = connector.toString();
  setEnvValues(envFile, values);
  if (localBinding) {
    const name = `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_${localBinding}`;
    setEnvValues(".dev.vars", { [name]: connector.toString() });
    console.log(`Saved ${name} in .dev.vars.`);
  }

  // Prove the new password works, as the connector, before anything relies on it.
  const check = new pg.Client({ connectionString: connector.toString() });
  check.on("error", () => {});
  await check.connect();
  const [me] = (await check.query("SELECT current_user")).rows;
  await check.end();

  console.log(`Set a new password for ${me.current_user} on the branch in ${envFile}, and saved ${Object.keys(values).join(" and ")} there.`);
} catch (error) {
  // Only the message: never the URL or the password.
  console.error(`Failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await client.end().catch(() => {});
}
