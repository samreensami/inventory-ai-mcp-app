// node scripts/check-build.ts --env staging | production
// Checks the build in .cloudflare/output before CI keeps it, and again before it is deployed.
import { readFileSync } from "node:fs";
import { deployedEnvironment } from "./environment.ts";
import { buildProblems } from "./release-lib.ts";

const { name } = deployedEnvironment(process.argv);
const read = (path: string): unknown => JSON.parse(readFileSync(`.cloudflare/output/v1/${path}`, "utf8"));
const { buildContext } = read("config.json") as { buildContext?: { mode?: unknown } };
const problems = buildProblems(name, buildContext?.mode, read("workers/default/worker.config.json"));
for (const problem of problems) console.error(problem);
console.log(problems.length ? `This build must not go to ${name}.` : `The build is ${name}'s, and holds nothing of the other environment's.`);
process.exitCode = problems.length ? 1 : 0;
