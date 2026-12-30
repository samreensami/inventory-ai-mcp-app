// The decisions the CI/CD pipeline makes (.github/workflows/step-18.yml), kept
// apart from the scripts that run them so test/release.test.ts can try each one.
import { ENVIRONMENTS, type EnvironmentName } from "../environments.ts";

const STEP = "step-18-deploy-and-test/";
const WORKFLOW = ".github/workflows/step-18.yml";

/**
 * Notes and pictures: files that never reach the Worker. A short list of
 * places, not "every .md file", because the skills in src/skills/ are markdown
 * and ARE part of the app. Anything not listed here counts as a change.
 */
const NOTES = /^(?:[^/]+\.(?:md|png)|(?:evals|verification)\/[^/]+\.(?:md|png))$/;

/** True if any of these changed files (paths from the repo root) needs a deploy. */
export function needsDeploy(changed: readonly string[]): boolean {
  return changed.some((file) => file === WORKFLOW || (file.startsWith(STEP) && !NOTES.test(file.slice(STEP.length))));
}

/** What GitHub knows about the newest deployment to staging. */
export interface StagingDeployment {
  sha: string;
  state: string;
}

/**
 * Why this commit must not go to production, or null if it may. Approvals can
 * wait for days: without this, approving an old one would put old code live.
 */
export function whyNotRelease(sha: string, staging: StagingDeployment | null): string | null {
  if (!staging) return "Nothing has been deployed to staging.";
  if (staging.sha !== sha) return `Staging's newest deployment is commit ${staging.sha.slice(0, 7)}, not ${sha.slice(0, 7)}. Approve that one instead.`;
  if (staging.state !== "success") return `Staging's deployment of this commit is "${staging.state}", not "success".`;
  return null;
}

/** Every string in a value, however deep. */
const strings = (part: unknown): string[] =>
  typeof part === "string" ? [part] : part && typeof part === "object" ? Object.values(part).flatMap(strings) : [];

/**
 * What is wrong with a build, from its worker.config.json and the mode it
 * recorded: built for another environment, holding any of the other
 * environment's names or IDs, or carrying a secret's value.
 */
export function buildProblems(name: EnvironmentName, mode: unknown, workerConfig: unknown): string[] {
  const problems: string[] = [];
  const { envFiles: _own, ...mine } = ENVIRONMENTS[name];
  const { envFiles: _theirs, ...others } = ENVIRONMENTS[name === "staging" ? "production" : "staging"];
  const found = new Set(strings(workerConfig));
  if (mode !== name) problems.push(`It was built in mode "${String(mode)}".`);
  if ((workerConfig as { name?: unknown }).name !== mine.worker) problems.push(`Its Worker isn't ${mine.worker}.`);
  for (const id of [mine.url, mine.authDb.id, mine.config.id, mine.hyperdrive.id, mine.hyperdriveNorthwind.id]) {
    if (!id || !found.has(id)) problems.push(`It is missing ${id ?? "an ID"}.`);
  }
  for (const value of strings(others)) if (found.has(value)) problems.push(`It holds the other environment's ${value}.`);
  for (const [key, binding] of Object.entries((workerConfig as { env?: Record<string, unknown> }).env ?? {})) {
    // A secret is only ever declared: a value here would be in the uploaded artifact, which is public.
    if ((binding as { type?: string }).type === "secret" && Object.keys(binding as object).length > 1) problems.push(`It carries a value for the secret ${key}.`);
  }
  return problems;
}

/** A queue as `cf queues list` returns it: only what the check below reads. */
export interface LiveQueue {
  queue_name: string;
  consumers?: { script?: string; dead_letter_queue?: string; settings?: Record<string, number | undefined> }[];
}
/** A Workflow as `cf workflows get` returns it. */
export interface LiveWorkflow {
  script_name?: string;
  class_name?: string;
}

/**
 * How the build's queue and Workflow settings differ from the live ones. CI
 * releases code only, because its token can't change queues. So a changed
 * setting must stop the release: otherwise the code would go live without it.
 */
export function settingsProblems(workerConfig: unknown, queues: readonly LiveQueue[], workflows: Readonly<Record<string, LiveWorkflow>>): string[] {
  const config = workerConfig as { name: string; triggers?: Record<string, unknown>[]; exports?: Record<string, Record<string, unknown>> };
  const problems: string[] = [];
  const wanted = new Set<unknown>();
  for (const { type, name, deadLetterQueue, maxBatchSize, maxBatchTimeout, maxRetries, maxConcurrency, retryDelay, ...rest } of config.triggers ?? []) {
    if (type !== "queue" || Object.keys(rest).length > 0) {
      problems.push(`This check doesn't know the trigger ${[type, name, ...Object.keys(rest)].join(" ")}.`);
      continue;
    }
    wanted.add(name);
    const live = queues.find((queue) => queue.queue_name === name)?.consumers?.find((consumer) => consumer.script === config.name);
    if (!live) {
      problems.push(`${config.name} doesn't consume the queue ${String(name)}.`);
      continue;
    }
    for (const [label, built, now] of [
      ["deadLetterQueue", deadLetterQueue, live.dead_letter_queue],
      ["maxBatchSize", maxBatchSize, live.settings?.batch_size],
      // The config counts seconds, the API milliseconds.
      ["maxBatchTimeout", maxBatchTimeout === undefined ? undefined : Number(maxBatchTimeout) * 1000, live.settings?.max_wait_time_ms],
      ["maxRetries", maxRetries, live.settings?.max_retries],
      ["maxConcurrency", maxConcurrency, live.settings?.max_concurrency],
      ["retryDelay", retryDelay, live.settings?.retry_delay],
    ] as const) {
      if ((built ?? null) !== (now ?? null)) problems.push(`${String(name)}: ${label} is ${String(built)} in this build and ${String(now)} live.`);
    }
  }
  for (const queue of queues) {
    if (!wanted.has(queue.queue_name) && queue.consumers?.some((consumer) => consumer.script === config.name)) problems.push(`${config.name} still consumes ${queue.queue_name}, which this build doesn't.`);
  }
  for (const [className, { type, name, ...rest }] of Object.entries(config.exports ?? {})) {
    if (type !== "workflow") continue;
    const live = workflows[String(name)];
    if (live?.script_name !== config.name || live.class_name !== className) problems.push(`The Workflow ${String(name)} doesn't run ${className} from ${config.name}.`);
    if (Object.keys(rest).length > 0) problems.push(`This check doesn't know the Workflow settings ${Object.keys(rest).join(", ")}.`);
  }
  return problems;
}

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Better Auth's own endpoints that src/auth/closed-endpoints.ts must keep shut. */
const CLOSED = ["create", "list", "invite-member", "remove-member", "update-member-role"];

/** What a stranger must see at a deployed server. Signs in to nothing and changes nothing. */
export async function liveProblems(url: string, get: Fetch): Promise<string[]> {
  const problems: string[] = [];
  const json = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  const expectStatus = async (label: string, want: number, path: string, init?: RequestInit): Promise<Response | null> => {
    try {
      const response = await get(url + path, { redirect: "manual", signal: AbortSignal.timeout(20_000), ...init });
      if (response.status !== want) problems.push(`${label}: answered ${response.status}, not ${want}.`);
      return response.status === want ? response : null;
    } catch {
      problems.push(`${label}: no answer.`);
      return null;
    }
  };
  const list = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  await expectStatus("/mcp without a token", 401, "/mcp", { method: "POST", headers: json, body: list });
  await expectStatus("/mcp with a fake token", 401, "/mcp", { method: "POST", headers: { ...json, authorization: "Bearer fake.token.value" }, body: list });
  await expectStatus("The sign-in page", 200, "/sign-in");
  for (const endpoint of CLOSED) {
    await expectStatus(`organization/${endpoint}`, 404, `/api/auth/organization/${endpoint}`, { method: "POST", headers: json, body: "{}" });
  }
  // The address inside every access token: a build for the other environment would show here.
  for (const [label, path, key, want] of [
    ["The resource's address", "/.well-known/oauth-protected-resource/mcp", "resource", `${url}/mcp`],
    ["The sign-in server's address", "/.well-known/oauth-authorization-server/api/auth", "issuer", `${url}/api/auth`],
  ] as const) {
    const response = await expectStatus(label, 200, path);
    const body = (await response?.json().catch(() => null)) as Record<string, unknown> | null | undefined;
    if (response && body?.[key] !== want) problems.push(`${label} isn't ${want}.`);
  }
  return problems;
}
