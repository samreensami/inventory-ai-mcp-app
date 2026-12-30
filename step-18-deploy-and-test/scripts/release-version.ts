// CI's deploy: node scripts/release-version.ts --env staging | production [--tag T] [--message M] [--dry-run]
// Uploads the build in .cloudflare/output as a new version, then makes it live.
// Not `cf deploy`, which also rewrites the queue consumers and the Workflow and
// so needs a token that can change EVERY queue in the account. This way the
// token only reads them. Changed settings go out by hand: npm run deploy:<environment>.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flag } from "./env-file.ts";
import { deployedEnvironment } from "./environment.ts";
import { type LiveQueue, type LiveWorkflow, settingsProblems } from "./release-lib.ts";

const { name, worker, reportWorkflow } = deployedEnvironment(process.argv);
const dryRun = process.argv.includes("--dry-run");

/** Runs cf without a shell, so no value can be read as a command. */
const cf = (args: string[], env: Record<string, string> = {}, stdout: "pipe" | "inherit" = "inherit"): string =>
  execFileSync(process.execPath, ["node_modules/cf/bin/cf", ...args], { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", stdout, "inherit"] }) ?? "";

const config: unknown = JSON.parse(readFileSync(".cloudflare/output/v1/workers/default/worker.config.json", "utf8"));
// The upload below takes its Worker from the build, so a wrong build must stop here.
if ((config as { name?: unknown }).name !== worker) throw new Error(`This build isn't ${name}'s.`);

const queues = JSON.parse(cf(["queues", "list", "--per-page", "100"], {}, "pipe")) as LiveQueue[];
const workflow = JSON.parse(cf(["workflows", "get", reportWorkflow], {}, "pipe")) as LiveWorkflow;
const problems = settingsProblems(config, queues, { [reportWorkflow]: workflow });
if (problems.length > 0) {
  for (const problem of problems) console.error(problem);
  console.error(`Nothing was released. CI releases code only: put these settings live by hand with npm run deploy:${name}, then run this again.`);
  process.exit(1);
}
console.log("The queue and Workflow settings match the live ones.");

const labels = ["--tag", "--message"].flatMap((label) => {
  const value = flag(process.argv, label);
  return value ? [label, value] : [];
});
if (dryRun) {
  cf(["workers", "versions", "create", "--prebuilt", "--dry-run", ...labels]);
} else {
  const folder = mkdtempSync(join(tmpdir(), "release-"));
  try {
    const output = join(folder, "upload.jsonl");
    cf(["workers", "versions", "create", "--prebuilt", ...labels], { WRANGLER_OUTPUT_FILE_PATH: output });
    const records = readFileSync(output, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { type?: string; worker_name?: string; version_id?: string });
    const upload = records.find((record) => record.type === "version-upload");
    if (!upload?.version_id || upload.worker_name !== worker) throw new Error("The upload gave no version for this Worker, so nothing was made live.");
    cf(["workers", "deployments", "create", "--worker", worker, "--strategy", "percentage", "--versions", JSON.stringify([{ version_id: upload.version_id, percentage: 100 }])]);
    console.log(`${name} now runs version ${upload.version_id}.`);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}
