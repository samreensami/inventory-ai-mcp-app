// npm run dev -> `wrangler dev`, with the HYPERDRIVE binding pointed at your dev branch.
//
// Locally, `wrangler dev` doesn't go through Hyperdrive: it connects straight
// to the string in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE.
// Wrangler reads that only from the environment, not from .dev.vars, so this
// copies it from .dev.vars (written there by `npm run db:connector-password`)
// into Wrangler's environment, without printing it.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { readEnvFile } from "./env-file.ts";

const NAME = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE";
const value = readEnvFile(".dev.vars")[NAME];
if (!value) {
  console.error(`${NAME} is missing from .dev.vars. Run: npm run db:connector-password`);
  process.exit(1);
}
if (!new URL(value).username.startsWith("stockroom_connector")) {
  console.error(`${NAME} must use the stockroom_connector role, so local runs meet row-level security like production.`);
  process.exit(1);
}

const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const child = spawn(process.execPath, [wrangler, "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, [NAME]: value },
});
child.on("exit", (code) => process.exit(code ?? 0));
