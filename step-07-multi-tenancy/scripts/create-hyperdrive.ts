// npm run hyperdrive:create                      -> creates learn-mcp-step-07-db (the shared database)
// npm run hyperdrive:create -- --env-file .dev.vars.tenant-northwind --name learn-mcp-step-07-tenant-northwind
//                                                 -> an enterprise company's own database
// npm run hyperdrive:create -- --update <id>     -> after a new connector password
//
// Creates (or updates) the Hyperdrive config for the production branch, with
// query caching OFF, from CONNECTOR_DATABASE_URL in .dev.vars.step-07 (written
// by connector-password.ts). It prints only the config's ID, which isn't a
// secret: put it in wrangler.jsonc.
//
// Wrangler takes the connection string only as an argument, so this runs
// Wrangler directly (no shell): the string never reaches your shell history
// or this script's output. It is visible to other programs on your computer
// for the few seconds the command runs.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { flag, readEnvFile } from "./env-file.ts";

const NAME = flag(process.argv, "--name") ?? "learn-mcp-step-07-db";
// One config per database, named after this step so steps never share one.
if (!/^learn-mcp-step-07-(db|tenant-[a-z0-9]+)$/.test(NAME)) {
  console.error(`--name must be learn-mcp-step-07-db or learn-mcp-step-07-tenant-<slug>, not ${NAME}.`);
  process.exit(1);
}
const envFile = flag(process.argv, "--env-file") ?? ".dev.vars.step-07";
// A tenant's config must come from that tenant's own file, and the shared
// config from the shared one, so a mix-up can't point a company's binding at
// another company's database.
const slug = NAME.match(/^learn-mcp-step-07-tenant-([a-z0-9]+)$/)?.[1];
if (slug ? envFile !== `.dev.vars.tenant-${slug}` : envFile.startsWith(".dev.vars.tenant-")) {
  console.error(`--name ${NAME} and --env-file ${envFile} don't belong together.`);
  process.exit(1);
}
const updateId = flag(process.argv, "--update");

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
const url = parsed.toString();

const args = updateId
  ? ["hyperdrive", "update", updateId, `--connection-string=${url}`, "--caching-disabled"]
  : ["hyperdrive", "create", NAME, `--connection-string=${url}`, "--caching-disabled"];
const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const run = spawnSync(process.execPath, [wrangler, ...args], { encoding: "utf8" });

// Hide the string and the password in anything Wrangler printed.
const hide = (text: string) =>
  [url, saved, decodeURIComponent(parsed.password), parsed.password].reduce((t, secret) => t.replaceAll(secret, "<hidden>"), text);
const output = hide(`${run.stdout ?? ""}\n${run.stderr ?? ""}`);

if (run.status !== 0) {
  console.error(`wrangler hyperdrive ${updateId ? "update" : "create"} failed:\n${output}`);
  process.exit(1);
}
const id = updateId ?? output.match(/\b([0-9a-f]{32})\b/)?.[1];
console.log(updateId ? `Updated Hyperdrive config ${updateId}, caching off.` : `Created Hyperdrive config ${NAME}, caching off.`);
console.log(id ? `ID: ${id}` : `Couldn't find the ID in Wrangler's output:\n${output}`);
