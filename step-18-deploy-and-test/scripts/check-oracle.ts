// npm run check:oracle -- --env staging | production
//
// Level 4 of docs/agentic-app-verification.md: calls the DEPLOYED server's
// tools over MCP as two test users, and compares every structured result with
// verification/oracle.md. Read-only: it asks for the sales:read scope alone, so
// it couldn't write even by mistake.
//
// You sign in yourself, in your own browser, once per user. The script never
// sees a password. It keeps the two access tokens in memory, never prints or
// saves them, and asks for no refresh token.
//
// Writes verification/oracle-results-<environment>.md. Exits 1 on any mismatch,
// except in a case the oracle marks as expected to fail, which must mismatch.
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { deployedEnvironment } from "./environment.ts";
import { type Check, type Json, type Outcome, type ToolCall, type User, callsFor, compareCase, compareCrossTenant, orgIds, outcomeOf, parseOracle } from "./oracle-lib.ts";

const target = deployedEnvironment(process.argv);
const ORIGIN = target.url;
const MCP_URL = `${ORIGIN}/mcp`;
const AUTH = `${ORIGIN}/api/auth`;
const PROTOCOL_VERSION = "2026-07-28";
const LOCAL = "http://127.0.0.1:8917";
const REDIRECT = `${LOCAL}/callback`;
const SCOPE = "sales:read";
const SIGN_IN_MINUTES = 15;
const USERS: User[] = ["Northwind", "Riverside"];

const root = join(import.meta.dirname, "..");
const read = (path: string): string => readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n");

// Read and check everything local first, so a mistake there costs no sign-in.
const oracleText = read("verification/oracle.md");
const cases = parseOracle(oracleText);
const orgs = orgIds(oracleText, target.name);
const policies = { riverside: read("policies/shared-company/discounts.md"), northwind: read("policies/northwind/discounts.md") };
cases.forEach(callsFor);

// --- Signing in -------------------------------------------------------------

async function registerClient(): Promise<string> {
  const response = await fetch(`${AUTH}/oauth2/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Step 18 oracle check",
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      scope: SCOPE,
    }),
  });
  if (!response.ok) throw new Error(`Could not register with the sign-in server: HTTP ${response.status}.`);
  return ((await response.json()) as { client_id: string }).client_id;
}

/** The company a token speaks for. Read only to catch a mix-up of users; the server does the real check. */
function companyIn(token: string): unknown {
  return (JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString()) as Json).org_id;
}

/** Waits on this computer only (127.0.0.1) until both users have signed in. */
function signInBoth(clientId: string): Promise<Record<User, string>> {
  // PKCE and state are fresh for each user, so a code can only finish its own sign-in.
  const pending = new Map(USERS.map((user) => [user, { state: randomBytes(24).toString("base64url"), verifier: randomBytes(32).toString("base64url") }]));
  const tokens = new Map<User, string>();

  return new Promise((resolve, reject) => {
    const finish = (error?: Error): void => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      if (error) reject(error);
      else resolve(Object.fromEntries(tokens) as Record<User, string>);
    };
    const timer = setTimeout(() => finish(new Error(`Nobody finished signing in within ${SIGN_IN_MINUTES} minutes.`)), SIGN_IN_MINUTES * 60_000);

    const handle = async (url: URL): Promise<{ status: number; text?: string; location?: string }> => {
      const starting = USERS.find((user) => url.pathname === `/${user.toLowerCase()}`);
      if (starting) {
        const { state, verifier } = pending.get(starting)!;
        const query = new URLSearchParams({
          response_type: "code", client_id: clientId, redirect_uri: REDIRECT, scope: SCOPE, state, resource: MCP_URL,
          code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
        });
        return { status: 302, location: `${AUTH}/oauth2/authorize?${query}` };
      }
      if (url.pathname !== "/callback") return { status: 404, text: "Not found." };

      const user = USERS.find((u) => pending.get(u)!.state === url.searchParams.get("state"));
      if (!user) return { status: 400, text: "This sign-in wasn't started by the running script. Open its link again." };
      const code = url.searchParams.get("code");
      if (!code) return { status: 400, text: `Sign-in stopped (${url.searchParams.get("error") ?? "no code"}). Open ${LOCAL}/${user.toLowerCase()} to try again.` };
      const response = await fetch(`${AUTH}/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", client_id: clientId, code, code_verifier: pending.get(user)!.verifier, redirect_uri: REDIRECT, resource: MCP_URL }),
      });
      if (!response.ok) return { status: 502, text: `The sign-in server refused the code (HTTP ${response.status}). Open ${LOCAL}/${user.toLowerCase()} to try again.` };
      const { access_token: token } = (await response.json()) as { access_token: string };
      if (companyIn(token) !== orgs[user]) {
        console.log(`${user}: signed in, but to a different company. Try again in a private window.`);
        return { status: 400, text: `That account isn't ${user}'s test user. Open ${LOCAL}/${user.toLowerCase()} in a private window and sign in with the right one.` };
      }
      tokens.set(user, token);
      console.log(`${user}: signed in.`);
      return { status: 200, text: `${user} is signed in. You can close this tab.` };
    };

    const server = createServer((req, res) => {
      handle(new URL(req.url ?? "/", LOCAL))
        .catch((error: unknown) => ({ status: 500, text: `Sign-in failed: ${error instanceof Error ? error.message : "unknown error"}`, location: undefined }))
        .then(({ status, text, location }) => {
          res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", ...(location && { location }) });
          res.end(text, () => tokens.size === USERS.length && finish());
        });
    });
    server.on("error", finish);
    server.listen(8917, "127.0.0.1", () => {
      console.log("Sign in as each test user. Use a private window for the second, so the first one's sign-in isn't reused:");
      for (const user of USERS) console.log(`  ${user}: ${LOCAL}/${user.toLowerCase()}`);
    });
  });
}

// --- Calling the tools --------------------------------------------------------

interface ToolResult {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  structuredContent?: Json;
}

/** One tools/call. A failure is thrown, and becomes a mismatch of its case. */
async function callTool(token: string, { tool, args }: ToolCall): Promise<ToolResult> {
  const response = await fetch(MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${token}`,
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": tool,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: tool,
        arguments: args,
        _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
      },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`${tool}: HTTP ${response.status}`);
  const { result, error } = (await response.json()) as { result?: ToolResult; error?: { message: string } };
  if (!result) throw new Error(`${tool}: ${error?.message ?? "no result"}`);
  if (result.isError) throw new Error(`${tool} reported an error: ${result.content?.[0]?.text ?? "no text"}`);
  if (!result.structuredContent) throw new Error(`${tool} returned no structured result`);
  return result;
}

// --- Run ------------------------------------------------------------------------

const tokens = await signInBoth(await registerClient());

const report: { id: number; title: string; user: User; calls: ToolCall[]; checks: Check[]; outcome: Outcome }[] = [];
for (const oracle of cases) {
  const calls = callsFor(oracle);
  let checks: Check[];
  let compared = true;
  try {
    const results = await Promise.all(calls.map((call) => callTool(tokens[call.user], call)));
    checks =
      oracle.id === 10
        ? compareCrossTenant(oracle, { riverside: results[0], northwind: results[1] }, policies, orgs.Northwind)
        : compareCase(oracle, results.map((r) => r.structuredContent!));
  } catch (error) {
    compared = false;
    checks = [{ what: "the tool call", expected: "a structured result", got: error instanceof Error ? error.message : String(error), ok: false }];
  }
  report.push({ id: oracle.id, title: oracle.title, user: oracle.user, calls, checks, outcome: outcomeOf(oracle, checks, compared) });
}

const linesFor = (outcome: Outcome): string[] =>
  report.filter((r) => r.outcome === outcome).flatMap((r) => {
    const wrong = r.checks.filter((c) => !c.ok);
    if (wrong.length === 0) return [`Case ${r.id} (${r.user}) matched, but the oracle expects it to fail`];
    return wrong.map((c) => `Case ${r.id} (${r.user}), ${c.what}: oracle ${c.expected}, server ${c.got}`);
  });
const mismatches = linesFor("FAIL");
const expected = linesFor("EXPECTED FAIL");
const trials = cases.filter((c) => c.expectedToFail).length;
const totals = `${report.filter((r) => r.outcome === "PASS").length} of ${cases.length - trials} cases match. ${report.filter((r) => r.outcome === "EXPECTED FAIL").length} of ${trials} expected failures caught.`;

for (const r of report) {
  console.log(`\n${r.outcome}  ${r.id}. ${r.title} (${r.user})`);
  for (const c of r.checks) console.log(`      ${c.ok ? "ok " : "NOT"}  ${c.what}: oracle ${c.expected}, server ${c.got}`);
}
console.log(`\n${totals}`);
for (const m of expected) console.log(`EXPECTED MISMATCH  ${m}`);
for (const m of mismatches) console.log(`MISMATCH  ${m}`);

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");
writeFileSync(
  join(root, `verification/oracle-results-${target.name}.md`),
  [
    "# Oracle comparison",
    "",
    `Written by \`npm run check:oracle -- --env ${target.name}\` at ${new Date().toISOString()}, against ${MCP_URL}. Don't edit it by hand: run the script again.`,
    "",
    `**${totals}**`,
    "",
    "## Mismatches",
    "",
    ...(mismatches.length ? mismatches.map((m) => `- ${m}`) : ["None."]),
    "",
    "## Expected mismatches",
    "",
    "These cases are wrong on purpose, to prove the comparison catches a wrong answer.",
    "",
    ...(expected.length ? expected.map((m) => `- ${m}`) : ["None."]),
    "",
    "## Every value compared",
    "",
    "| Case | Asked as | Compared | Oracle | Server | Match |",
    "| --- | --- | --- | --- | --- | --- |",
    ...report.flatMap((r) => r.checks.map((c) => `| ${r.id}. ${cell(r.title)} | ${r.user} | ${cell(c.what)} | ${cell(c.expected)} | ${cell(c.got)} | ${c.ok ? "yes" : "**NO**"} |`)),
    "",
    "## The calls",
    "",
    ...report.flatMap((r) => r.calls.map((c) => `- Case ${r.id}, as ${c.user}: \`${c.tool}\` \`${JSON.stringify(c.args)}\``)),
    "",
  ].join("\n"),
);
process.exitCode = mismatches.length ? 1 : 0;
