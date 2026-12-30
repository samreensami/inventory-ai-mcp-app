// CI only (.github/workflows/step-18.yml). Two questions about staging's newest deployment:
//   node scripts/release-gate.ts changes   has anything but notes changed since it? (writes deploy=true|false)
//   node scripts/release-gate.ts release   is it this commit, and did it work? (fails if not)
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { type StagingDeployment, needsDeploy, whyNotRelease } from "./release-lib.ts";

const { GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_SHA, GITHUB_TOKEN, GITHUB_OUTPUT, STAGING_ENVIRONMENT } = process.env;
if (!GITHUB_API_URL || !GITHUB_REPOSITORY || !GITHUB_SHA || !GITHUB_TOKEN || !STAGING_ENVIRONMENT) throw new Error("This script runs in GitHub Actions only.");

async function api<T>(path: string): Promise<T> {
  const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/${path}`, {
    headers: { authorization: `Bearer ${GITHUB_TOKEN}`, accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`GitHub answered ${response.status} for ${path}.`);
  return (await response.json()) as T;
}

async function stagingDeployment(): Promise<StagingDeployment | null> {
  const [newest] = await api<{ id: number; sha: string }[]>(`deployments?environment=${STAGING_ENVIRONMENT}&per_page=1`);
  if (!newest) return null;
  const [status] = await api<{ state: string }[]>(`deployments/${newest.id}/statuses?per_page=1`);
  return { sha: newest.sha, state: status?.state ?? "pending" };
}

/** Files changed since a commit, or null if git can't tell (it isn't in this history). */
function changedSince(sha: string): string[] | null {
  try {
    return execFileSync("git", ["diff", "--name-only", sha, GITHUB_SHA!], { encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    return null;
  }
}

const staging = await stagingDeployment();
if (process.argv[2] === "changes") {
  // Compared with what is ON STAGING, not with the last push: a fix whose own
  // run failed is still picked up by the notes commit after it. Unsure means deploy.
  const changed = staging?.state === "success" ? changedSince(staging.sha) : null;
  const deploy = changed === null || needsDeploy(changed);
  console.log(deploy ? "Something the Worker uses has changed: deploying." : "Only notes or pictures changed since staging's last deploy: nothing to deploy.");
  if (GITHUB_OUTPUT) appendFileSync(GITHUB_OUTPUT, `deploy=${deploy}\n`);
} else if (process.argv[2] === "release") {
  const reason = whyNotRelease(GITHUB_SHA, staging);
  console.log(reason ?? "This commit is the one on staging.");
  process.exitCode = reason ? 1 : 0;
} else {
  throw new Error("Say which: changes or release.");
}
