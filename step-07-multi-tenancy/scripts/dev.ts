// npm run dev -> `wrangler dev`, with every Hyperdrive binding pointed at a dev branch.
//
// Locally, `wrangler dev` doesn't go through Hyperdrive: for each binding it
// connects straight to the string in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
// Wrangler reads those only from the environment, not from .dev.vars, so this
// copies them from .dev.vars (written there by `npm run db:connector-password`)
// into Wrangler's environment, without printing them.
//
// Every binding in wrangler.jsonc needs one: HYPERDRIVE (your shared dev
// branch) and each HYPERDRIVE_TENANT_<SLUG> (that company's own dev branch).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readEnvFile } from "./env-file.ts";

const PREFIX = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_";
const bindings = [...readFileSync("wrangler.jsonc", "utf8").matchAll(/"binding"\s*:\s*"(HYPERDRIVE(?:_TENANT_[A-Z0-9]+)?)"/g)].map((m) => m[1]!);
const devVars = readEnvFile(".dev.vars");
const values: Record<string, string> = {};

for (const binding of bindings) {
  const name = `${PREFIX}${binding}`;
  const value = devVars[name];
  if (!value) {
    const slug = binding.replace(/^HYPERDRIVE_TENANT_/, "").toLowerCase();
    console.error(
      `${name} is missing from .dev.vars. Run: ` +
        (binding === "HYPERDRIVE"
          ? "npm run db:connector-password"
          : `npm run db:connector-password -- --env-file .dev.vars.tenant-${slug}-dev --local-binding ${binding}` +
            ` (after creating a dev branch in that company's Neon project; see TENANCY.md section 10)`),
    );
    process.exit(1);
  }
  if (!new URL(value).username.startsWith("stockroom_connector")) {
    console.error(`${name} must use the stockroom_connector role, so local runs meet row-level security like production.`);
    process.exit(1);
  }
  values[name] = value;
}

const wrangler = join(import.meta.dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const child = spawn(process.execPath, [wrangler, "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, ...values },
});
child.on("exit", (code) => process.exit(code ?? 0));
