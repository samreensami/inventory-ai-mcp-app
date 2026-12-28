// npm run evals -- --env staging | production [--choice | --connector]
//
// Runs evals/prompts.json against the Claude API. IT COSTS MONEY (API credits).
// With no credits, follow evals/CHECKLIST.md by hand instead.
//   Part 1, --choice: all 30 prompts, with the tool definitions from the deployed
//     server's tools/list. Records which tool Claude picks. Nothing runs.
//   Part 2, --connector: the few read-only prompts marked "connector", which
//     really call the deployed server. Write tools are switched off.
// Both by default. Writes evals/results-api.md; exits non-zero if a prompt fails.
//
// Needs a git-ignored .dev.vars.evals, made by you (see .dev.vars.example):
//   ANTHROPIC_API_KEY  from the Claude Console
//   EVAL_MCP_TOKEN     a short-lived access token for the deployed server, got by
//                      signing in with the MCP Inspector (scope sales:read is enough)
// The key comes only from that file, never from your shell, so this can't spend
// from another account by accident. Nothing here prints either value.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { readEnvFile } from "./env-file.ts";
import { deployedEnvironment } from "./environment.ts";
import { type Call, type EvalCase, type Grade, type ListedTool, MODEL, answerHas, choiceRequest, connectorRequest, evalSetSchema, gradeCalls } from "./evals-lib.ts";

const FILE = ".dev.vars.evals";
const MCP_URL = `${deployedEnvironment(process.argv).url}/mcp`;
const PROTOCOL_VERSION = "2026-07-28";
const EVALS = join(import.meta.dirname, "..", "evals");

function stop(message: string): never {
  console.error(message);
  process.exit(1);
}

// Checked before anything is sent.
const keys = existsSync(FILE) ? readEnvFile(FILE) : {};
const apiKey = keys.ANTHROPIC_API_KEY;
const token = keys.EVAL_MCP_TOKEN;
if (!apiKey || !token) stop(`Nothing was sent. ${FILE} needs ANTHROPIC_API_KEY and EVAL_MCP_TOKEN. No API credits? Follow evals/CHECKLIST.md by hand.`);

const only = process.argv.slice(2);
const parts = { choice: !only.includes("--connector"), connector: !only.includes("--choice") };
if (!parts.choice && !parts.connector) stop("Pass --choice or --connector, not both (leave them out to run both).");

const { cases } = evalSetSchema.parse(JSON.parse(readFileSync(join(EVALS, "prompts.json"), "utf8")));
const client = new Anthropic({ apiKey });
const today = new Date().toISOString().slice(0, 10);

/** The tool definitions a chat app would get, from the live server. */
async function listTools(): Promise<ListedTool[]> {
  const tools: ListedTool[] = [];
  let cursor: string | undefined;
  do {
    const response = await fetch(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${token}`,
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": "tools/list",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {
          ...(cursor !== undefined && { cursor }),
          _meta: { "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION, "io.modelcontextprotocol/clientCapabilities": {} },
        },
      }),
    });
    if (response.status === 401) stop("The server refused EVAL_MCP_TOKEN (401). It has probably expired: sign in again with the MCP Inspector.");
    if (!response.ok) stop(`tools/list failed: HTTP ${response.status}.`);
    const { result } = (await response.json()) as { result?: { tools: ListedTool[]; nextCursor?: string } };
    if (!result) stop("tools/list gave no result.");
    tools.push(...result.tools);
    cursor = result.nextCursor;
  } while (cursor !== undefined);
  return tools;
}

/** Any other ending (a refusal, a cut-off answer) isn't a result to grade. */
const unfinished = (reason: string | null): Grade => ({ ok: false, got: `stopped early: ${reason}` });

async function runChoice(c: EvalCase, tools: ListedTool[]): Promise<Grade> {
  const response = await client.messages.create(choiceRequest(c, tools, today));
  if (response.stop_reason !== "tool_use" && response.stop_reason !== "end_turn") return unfinished(response.stop_reason);
  // Read the structured blocks, never the text, to see which tool was picked.
  const calls: Call[] = response.content.flatMap((b) => (b.type === "tool_use" ? [{ tool: b.name, args: b.input }] : []));
  return gradeCalls(c, calls, tools);
}

async function runConnector(c: EvalCase, tools: ListedTool[]): Promise<Grade> {
  const request = connectorRequest(c, tools, { url: MCP_URL, token: token! }, today);
  const content: Anthropic.Beta.BetaContentBlock[] = [];
  let response = await client.beta.messages.create(request);
  content.push(...response.content);
  // pause_turn: a long turn that wants to go on. Send back what it said, unchanged.
  for (let i = 0; i < 3 && response.stop_reason === "pause_turn"; i++) {
    response = await client.beta.messages.create({ ...request, messages: [...request.messages, { role: "assistant", content }] });
    content.push(...response.content);
  }
  if (response.stop_reason !== "end_turn") return unfinished(response.stop_reason);
  const calls: Call[] = content.flatMap((b) => (b.type === "mcp_tool_use" ? [{ tool: b.name, args: b.input }] : []));
  const grade = gradeCalls(c, calls, tools);
  const failed = content.some((b) => b.type === "mcp_tool_result" && b.is_error);
  const answer = content.map((b) => (b.type === "text" ? b.text : "")).join("");
  const right = answerHas(answer, c.connector?.answer_has ?? []);
  return { ok: grade.ok && right && !failed, got: `${grade.got}${failed ? " (a tool call failed)" : ""}${right ? "" : " (the answer is missing an expected value)"}` };
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " / ");
const report: string[] = [`# Automated eval results`, "", `Model \`${MODEL}\`, ${today}, server \`${MCP_URL}\`. Written by \`npm run evals\`; widgets are checked by hand.`];
let failures = 0;

async function runPart(title: string, list: EvalCase[], run: (c: EvalCase) => Promise<Grade>): Promise<void> {
  report.push("", `## ${title}`, "", "| # | Prompt | Expected | Got | Result |", "| --- | --- | --- | --- | --- |");
  let passed = 0;
  // One at a time: the first request fills the prompt cache for the rest, and rate limits stay far away.
  for (const c of list) {
    const { ok, got } = await run(c);
    if (ok) passed++;
    else failures++;
    const expected = c.expect.map((e) => e.tool).join(" or ") || "no tool";
    report.push(`| ${c.id} | ${cell(c.prompt)} | ${expected} | ${cell(got)} | ${ok ? "pass" : "**fail**"} |`);
    console.log(`${ok ? "pass" : "FAIL"}  ${c.id}  ${expected}${ok ? "" : `  got: ${got}`}`);
  }
  report.push("", `**${passed} of ${list.length} passed.**`);
  console.log(`${title}: ${passed} of ${list.length} passed.`);
}

try {
  const tools = await listTools();
  if (parts.choice) await runPart("Part 1: tool choice (nothing runs)", cases, (c) => runChoice(c, tools));
  if (parts.connector) await runPart("Part 2: read-only prompts through the MCP connector", cases.filter((c) => c.connector), (c) => runConnector(c, tools));
} catch (error) {
  if (error instanceof Anthropic.AuthenticationError) stop(`The Claude API refused the key in ${FILE}.`);
  if (error instanceof Anthropic.RateLimitError) stop("The Claude API's rate limit was reached. Wait, then run it again.");
  if (error instanceof Anthropic.APIError) stop(`The Claude API answered ${error.status ?? "nothing"}: ${error.message}`);
  throw error;
}
writeFileSync(join(EVALS, "results-api.md"), `${report.join("\n")}\n`);
console.log("Saved to evals/results-api.md.");
process.exitCode = failures > 0 ? 1 : 0;
