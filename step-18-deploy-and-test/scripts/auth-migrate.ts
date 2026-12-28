// npm run auth:migrate -- --env dev | staging | production
//
// Applies migrations/ (Better Auth's tables) to one environment's own D1
// database. `--env dev` is the local copy that `npm run dev` uses.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { ENVIRONMENTS, idOf } from "../environments.ts";
import { flag } from "./env-file.ts";
import { deployedEnvironment } from "./environment.ts";

const local = flag(process.argv, "--env") === "dev";
const { authDb } = local ? ENVIRONMENTS.production : deployedEnvironment(process.argv);
console.log(local ? "Migrating the local copy of the sign-in database." : `Migrating ${authDb.name}, at Cloudflare.`);

const cf = join(import.meta.dirname, "..", "node_modules", "cf", "bin", "cf");
const args = ["d1", "migrations", "apply", idOf(authDb), "--dir", "migrations", ...(local ? ["--local"] : [])];
process.exitCode = spawnSync(process.execPath, [cf, ...args], { stdio: "inherit" }).status ?? 1;
