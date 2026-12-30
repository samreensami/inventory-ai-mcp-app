// npm run check:live -- --env staging | production
// What a stranger must see at the deployed server (scripts/release-lib.ts). No sign-in, no change.
// A new version can take a moment to reach every Cloudflare location, so it
// tries again for up to a minute before it calls the deploy bad.
import { setTimeout as wait } from "node:timers/promises";
import { deployedEnvironment } from "./environment.ts";
import { liveProblems } from "./release-lib.ts";

const { name, url } = deployedEnvironment(process.argv);
const until = Date.now() + 60_000;
let problems = await liveProblems(url, fetch);
while (problems.length > 0 && Date.now() < until) {
  await wait(5_000);
  problems = await liveProblems(url, fetch);
}
for (const problem of problems) console.error(problem);
console.log(problems.length ? `${name} FAILED the live check. To go back: in the Cloudflare dashboard, open the Worker, then Deployments, and roll back to the last good version.` : `${name} passed the live check: ${url}`);
process.exitCode = problems.length ? 1 : 0;
