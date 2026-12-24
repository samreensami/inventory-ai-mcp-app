import type { ServerContext } from "@modelcontextprotocol/server";

// Step 16, instruction 6: what one /mcp request is, for the audit log.
//
// src/index.ts reads the request's method and tool name BEFORE the MCP
// handler runs, so a call the SDK refuses by itself (a missing scope, bad
// arguments, a tool that doesn't exist) is recorded too. The note travels in
// the request's own authInfo, and whoever knows how it ended writes that in.

/**
 * ok            the tool did its job
 * asked         nothing done yet: the person was asked to confirm
 * declined      the person said no, or typed something else
 * refused       not allowed: scope, role or a confirmation that didn't check out
 * rate_limited  over a limit
 * invalid       never reached the tool: bad arguments or an unknown tool
 * error         the tool ran and failed
 */
export const OUTCOMES = ["ok", "asked", "declined", "refused", "rate_limited", "invalid", "error"] as const;
export type Outcome = (typeof OUTCOMES)[number];

/**
 * Step 17: for the outcome "error", which part failed. Only in the log line,
 * so you know where to look first (OBSERVABILITY.md).
 *
 * input          the caller can fix it: a wrong date, an unknown customer
 * database       the sales database (Neon, through Hyperdrive)
 * auth_database  the sign-in database (D1)
 * embeddings     Workers AI
 * queue          the import queue refused the messages
 * workflow       the report job could not be started or reached
 * state          the Durable Object with drafts, limits and confirmations
 * unexpected     a bug: the tool threw something nobody planned for
 */
export const ERROR_TYPES = ["input", "database", "auth_database", "embeddings", "queue", "workflow", "state", "unexpected"] as const;
export type ErrorType = (typeof ERROR_TYPES)[number];

export interface CallNote {
  /** A tool's name, or a tasks/ method. */
  action: string;
  outcome: Outcome | null;
  /** Set only when the outcome is "error". */
  errorType: ErrorType | null;
  /** Resolves when our own code has noted how the call ended. */
  noted: Promise<void>;
  /** Notes it. */
  note: (outcome: Outcome, errorType?: ErrorType | null) => void;
}

function newCall(action: string): CallNote {
  const { promise, resolve } = Promise.withResolvers<void>();
  const call: CallNote = {
    action,
    outcome: null,
    errorType: null,
    noted: promise,
    note: (outcome, errorType) => {
      call.outcome = outcome;
      call.errorType = outcome === "error" ? (errorType ?? "unexpected") : null;
      resolve();
    },
  };
  return call;
}

/** The same limit as the MCP SDK's own. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/** The methods besides tools/call that change something. */
const AUDITED_METHODS = new Set(["tasks/update", "tasks/cancel"]);

/** The body as text, or null if it is too big. Counts as it reads, so a missing Content-Length can't hide the size. */
async function readBody(request: Request): Promise<string | null> {
  if (!request.body) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

function refuse(status: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message }, id: null }), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export type ReadCall = { refused: Response } | { request: Request; call: CallNote | null };

/** Reads which call this is. `call` is null for anything the audit log doesn't record (lists, reads, polling). */
export async function readCall(request: Request): Promise<ReadCall> {
  if (request.method !== "POST") return { request, call: null };
  const body = await readBody(request);
  if (body === null) return { refused: refuse(413, "The request is too large.") };
  // The body can be read only once, so the MCP handler gets a copy of the request.
  const copy = new Request(request, { body });
  let message: unknown;
  try {
    message = JSON.parse(body);
  } catch {
    return { request: copy, call: null }; // The SDK answers with the spec's parse error.
  }
  // One message per request, as the spec says since 2025-06-18. A list of
  // them would be many calls that count, and are recorded, as one.
  if (Array.isArray(message)) return { refused: refuse(400, "Send one message per request.") };
  const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown } | null };
  if (method === "tools/call") return { request: copy, call: newCall(safeName(params?.name)) };
  if (typeof method === "string" && AUDITED_METHODS.has(method)) return { request: copy, call: newCall(method) };
  return { request: copy, call: null };
}

/** The caller chooses this text, so anything that doesn't look like a tool name isn't stored. */
function safeName(name: unknown): string {
  return typeof name === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(name) ? name : "unknown";
}

/** Writes down how the call ended. Does nothing for a call that isn't recorded. */
export function noteOutcome(ctx: Pick<ServerContext, "http">, outcome: Outcome, errorType?: ErrorType | null): void {
  const call = ctx.http?.authInfo?.extra?.call as CallNote | null | undefined;
  call?.note(outcome, errorType);
}
