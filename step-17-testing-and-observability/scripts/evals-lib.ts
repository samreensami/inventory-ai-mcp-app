// The tool-choice evals (step 17, instruction 4): the shape of evals/prompts.json,
// the requests sent to the Claude API, and the grading. No network and no files
// here, so test/evals.test.ts can check all of it for free. scripts/evals.ts runs it.
import type Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";

export const MODEL = "claude-opus-5-6";
/** Keeps the connector's tool list fixed if a long answer needs a second request. */
export const MCP_BETA = "mcp-client-2026-09-15";
const SERVER_NAME = "stockroom";
const MAX_TOKENS = 16_000;

const callSchema = z.strictObject({
  tool: z.string(),
  // Only the KEY arguments: others the model adds are fine.
  args: z.record(z.string(), z.unknown()),
  // The widget the client should open, or null.
  widget: z.string().startsWith("ui://").nullable(),
});

export const evalSetSchema = z.strictObject({
  about: z.string(),
  cases: z.array(
    z.strictObject({
      id: z.number().int(),
      prompt: z.string().min(3),
      // Any one of these is right. Empty means: no Stockroom tool at all.
      expect: z.array(callSchema),
      // True when the expected tool changes data, so it is never run for real.
      writes: z.boolean(),
      // What a person checks in the chat, in plain words.
      pass: z.string(),
      // Also run for real through the MCP connector. `answer_has`: text the answer must contain.
      connector: z.strictObject({ answer_has: z.array(z.string()) }).optional(),
    }),
  ),
});
export type EvalCase = z.infer<typeof evalSetSchema>["cases"][number];

/** One tool from the server's tools/list, as much of it as the evals need. */
export interface ListedTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown> & { type: "object" };
  annotations?: { readOnlyHint?: boolean };
}
export interface Call {
  tool: string;
  args: unknown;
}
export interface Grade {
  ok: boolean;
  got: string;
}

// ---- Requests ----

function base(evalCase: EvalCase, today: string) {
  return {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    output_config: { effort: "medium" as const },
    // The chat apps tell the model today's date too. No hint about tools: that is what we measure.
    system: `You are a helpful assistant for the staff of a small distributor. Today's date is ${today}.`,
    messages: [{ role: "user" as const, content: evalCase.prompt }],
  };
}

/** Part 1: the model sees every tool definition and picks. Nothing runs, so write tools are safe here. */
export function choiceRequest(evalCase: EvalCase, tools: ListedTool[], today: string): Anthropic.MessageCreateParamsNonStreaming {
  return {
    ...base(evalCase, today),
    tools: tools.map((t, i) => ({
      name: t.name,
      description: t.description ?? "",
      input_schema: t.inputSchema,
      // The definitions are the same in every request: cache them, so 29 of the 30 cost less.
      ...(i === tools.length - 1 && { cache_control: { type: "ephemeral" as const } }),
    })),
  };
}

/** Part 2: the API connects to the server and really runs tools, so only read-only ones are switched on. */
export function connectorRequest(
  evalCase: EvalCase,
  tools: ListedTool[],
  server: { url: string; token: string },
  today: string,
): Anthropic.Beta.MessageCreateParamsNonStreaming {
  if (evalCase.writes) throw new Error(`Prompt ${evalCase.id} changes data: it must not run through the connector.`);
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint === true);
  return {
    ...base(evalCase, today),
    betas: [MCP_BETA],
    mcp_servers: [{ type: "url", url: server.url, name: SERVER_NAME, authorization_token: server.token }],
    tools: [
      {
        type: "mcp_toolset",
        mcp_server_name: SERVER_NAME,
        // Off unless listed, so a new write tool can never slip in.
        default_config: { enabled: false },
        configs: Object.fromEntries(readOnly.map((t) => [t.name, { enabled: true }])),
      },
    ],
  };
}

// ---- Grading ----

const tidy = (text: string) => text.trim().replace(/\r\n/g, "\n").replace(/\s+/g, " ").toLowerCase();

/** True when `got` holds everything in `want`. Lists may be in any order and longer. */
export function matches(want: unknown, got: unknown): boolean {
  if (typeof want === "string") return typeof got === "string" && tidy(want) === tidy(got);
  if (Array.isArray(want)) return Array.isArray(got) && want.every((w) => got.some((g) => matches(w, g)));
  if (want !== null && typeof want === "object") {
    if (got === null || typeof got !== "object") return false;
    return Object.entries(want).every(([key, value]) => matches(value, (got as Record<string, unknown>)[key]));
  }
  return want === got;
}

/**
 * Right when one call is an expected one, or when no tool was expected and none
 * was called. A harmless extra lookup is fine; an extra call that writes is not.
 */
export function gradeCalls(evalCase: EvalCase, calls: Call[], tools: ListedTool[]): Grade {
  const got = calls.length === 0 ? "no tool" : calls.map((c) => `${c.tool} ${JSON.stringify(c.args)}`).join("; ");
  if (evalCase.expect.length === 0) return { ok: calls.length === 0, got };
  const readOnly = new Set(tools.filter((t) => t.annotations?.readOnlyHint === true).map((t) => t.name));
  const expected = (c: Call) => evalCase.expect.some((e) => e.tool === c.tool && matches(e.args, c.args));
  return { ok: calls.some(expected) && calls.every((c) => expected(c) || readOnly.has(c.tool)), got };
}

/** The answer's text must hold each expected piece. Thousands separators are ignored. */
export function answerHas(answer: string, pieces: string[]): boolean {
  const plain = tidy(answer).replace(/(\d),(?=\d)/g, "$1");
  return pieces.every((piece) => {
    const wanted = tidy(piece).replace(/(\d),(?=\d)/g, "$1");
    // A number must stand alone: 11 is not in 2,115.
    return /^\d+$/.test(wanted) ? new RegExp(`(?<![\\d.])${wanted}(?!\\d)`).test(plain) : plain.includes(wanted);
  });
}

// ---- The checklist ----

const WIDGET_NAMES: Record<string, string> = {
  "ui://stockroom/sales-chart.html": "sales chart",
  "ui://stockroom/orders-table.html": "orders table",
  "ui://stockroom/order-form.html": "order form",
  "ui://stockroom/task-status.html": "report status",
};

/** A prompt's row in evals/CHECKLIST.md, up to the columns a person fills in. */
export function checklistRow(c: EvalCase): string {
  const prompt = c.prompt.includes("\n") ? `${c.prompt.split("\n")[0]} *(copy it from [Prompt ${c.id}](#prompt-${c.id}) below)*` : c.prompt;
  const tools = c.expect.map((e) => `\`${e.tool}\``).join(" or ") || "no Stockroom tool";
  const widgets = [...new Set(c.expect.map((e) => (e.widget === null ? "none" : (WIDGET_NAMES[e.widget] ?? e.widget))))].join(" or ") || "none";
  return `| ${c.id}${c.writes ? " ✋" : ""} | ${prompt} | ${tools} | ${widgets} | ${c.pass} |`;
}
