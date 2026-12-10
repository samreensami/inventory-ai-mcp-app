// npm run dev -> `cf dev`, with every Hyperdrive binding pointed at a dev branch.
//
// Locally, `cf dev` doesn't go through Hyperdrive: for each binding it
// connects straight to the string in CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<BINDING>.
// It reads those from the environment, not from .dev.vars (which holds only
// the Worker's declared secrets and overrides), so this copies them from
// .dev.vars (written there by `npm run db:connector-password`) into cf's
// environment, without printing them.
//
// Every Hyperdrive binding in cloudflare.config.ts needs one: HYPERDRIVE (your
// shared dev branch) and each HYPERDRIVE_TENANT_<SLUG> (that company's own dev branch).
import { spawn } from "node:child_process";
import { join } from "node:path";
import { readEnvFile } from "./env-file.ts";
import { hyperdriveBindings } from "./worker-config.ts";

const PREFIX = "CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_";
const bindings = hyperdriveBindings();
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

const cf = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
const child = spawn(process.execPath, [cf, "dev", ...process.argv.slice(2)], {
  stdio: "inherit",
  env: { ...process.env, ...values },
});
child.on("exit", (code) => process.exit(code ?? 0));
