// Run these in YOUR OWN terminal, not through Claude: the request holds a password.
// npm run hyperdrive:create -- --env staging                     -> the shared database
// npm run hyperdrive:create -- --env staging --tenant northwind  -> Northwind's own database
// Add --update to replace the password in a config that exists (its ID is in environments.ts).
// Production's two configs already exist (step 14's), so there it only updates.
// Add --dry-run to any of them to see the request (password redacted) without sending it.
//
// Creates (or updates) one environment's Hyperdrive config, with query caching
// OFF, from CONNECTOR_DATABASE_URL in that environment's own env file (written
// by connector-password.ts). It prints only the config's ID, which isn't a
// secret: put it in environments.ts.
//
// cf sets caching off only through the raw request (--body), so this builds
// that request from the saved string and runs cf directly (no shell): the
// password never reaches your shell history, a file, or this script's output.
// It is visible to other programs on your computer for the few seconds the
// command runs. (docs/cloudflare-cli-with-your-agent.md, Hyperdrive section,
// has the by-hand version with hyperdrive.json.)
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { idOf } from "../environments.ts";
import { flag, readEnvFile } from "./env-file.ts";
import { deployedEnvironment } from "./environment.ts";

const target = deployedEnvironment(process.argv);
const tenant = flag(process.argv, "--tenant");
if (process.argv.includes("--tenant") && tenant !== "northwind") {
  console.error("--tenant takes northwind, the only company with its own database.");
  process.exit(1);
}
// The name and the env file come from the same row of environments.ts, so a
// mix-up can't point one environment, or one company, at another's database.
const config = tenant ? target.hyperdriveNorthwind : target.hyperdrive;
const envFile = tenant ? target.envFiles.northwind : target.envFiles.shared;
const NAME = config.name;
const updateId = process.argv.includes("--update") ? idOf(config) : undefined;
if (!updateId && config.id) {
  console.error(`${NAME} already exists. Add --update to give it the password now in ${envFile}.`);
  process.exit(1);
}
const dryRun = process.argv.includes("--dry-run");

const saved = readEnvFile(envFile).CONNECTOR_DATABASE_URL;
if (!saved) {
  console.error(`CONNECTOR_DATABASE_URL is missing from ${envFile}. Run: npm run db:connector-password -- --env-file ${envFile}`);
  process.exit(1);
}
const parsed = new URL(saved);
if (parsed.username !== "stockroom_connector") {
  console.error("CONNECTOR_DATABASE_URL must use the stockroom_connector role, never the owner.");
  process.exit(1);
}
// Cloudflare's Neon guide: give Hyperdrive the DIRECT host, because Hyperdrive
// does the pooling itself. Neon's pooled host is the direct one with
// "-pooler" added to the endpoint ID, so take it off if it is there.
const [endpoint, ...domain] = parsed.hostname.split(".");
if (endpoint?.endsWith("-pooler")) {
  parsed.hostname = [endpoint.slice(0, -"-pooler".length), ...domain].join(".");
  console.log("Using Neon's direct host (the saved string had the pooled -pooler host).");
}
const password = decodeURIComponent(parsed.password);

// The Hyperdrive API's request body. The name is kept on an update too.
const body = JSON.stringify({
  name: NAME,
  origin: {
    scheme: "postgres",
    host: parsed.hostname,
    port: Number(parsed.port || 5432),
    database: decodeURIComponent(parsed.pathname.slice(1)),
    user: decodeURIComponent(parsed.username),
    password,
  },
  caching: { disabled: true },
});

const args = updateId ? ["hyperdrive", "edit", updateId, "--body", body] : ["hyperdrive", "create", "--body", body];
if (dryRun) args.push("--dry-run");
const cf = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
const run = spawnSync(process.execPath, [cf, ...args], { encoding: "utf8" });

// Hide the string and the password in anything cf printed.
const hide = (text: string) =>
  [saved, parsed.toString(), password, parsed.password].reduce((t, secret) => (secret ? t.replaceAll(secret, "<hidden>") : t), text);
const output = hide(`${run.stdout ?? ""}\n${run.stderr ?? ""}`);

if (run.status !== 0) {
  console.error(`cf hyperdrive ${updateId ? "edit" : "create"} failed:\n${output}`);
  process.exit(1);
}
if (dryRun) {
  console.log(output);
  process.exit(0);
}
const id = updateId ?? output.match(/"id"\s*:\s*"([0-9a-f]{32})"/)?.[1];
console.log(updateId ? `Updated Hyperdrive config ${updateId}, caching off.` : `Created Hyperdrive config ${NAME}, caching off.`);
console.log(id ? `ID: ${id}` : "Couldn't find the ID in cf's output. Run `npx cf hyperdrive list` to find it.");
