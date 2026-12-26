// Step 17, instruction 5: every log line the Worker writes goes through
// logLine(): one JSON object per line, so Workers Logs can filter on a field
// (event, orgId, requestId, tool...) instead of searching text. What each
// event means is in OBSERVABILITY.md.
//
// Step 16, instruction 6: what a line may say. Our own fields hold IDs, counts
// and fixed words. An error's message comes from somewhere else (Postgres, a
// fetch, a library), and can repeat what it was given: a connection string
// with its password, a token, or the exact value a customer typed. So every
// error, and every text field, is cleaned here on its way to the log.
//
// This file imports nothing, because create-auth.ts also runs in Node.

const RULES: [pattern: RegExp, replacement: string][] = [
  // The login part of a connection string: scheme://user:password@host
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s@]+@/gi, "$1[hidden]@"],
  [/\bbearer\s+\S+/gi, "Bearer [hidden]"],
  // Signed tokens (three base64url parts, or our v1. confirmations).
  [/\beyJ[\w-]+\.[\w-]+(\.[\w-]*)?/g, "[hidden]"],
  [/\bv1\.[\w-]{16,}(\.[\w-]+)*/g, "[hidden]"],
  // Webhook signing secrets and Neon passwords.
  [/\b(whsec|npg)_\S+/g, "[hidden]"],
  // Postgres repeats a bad value: invalid input syntax for type date: "..."
  [/: "[^"]*"/g, ': "[hidden]"'],
];

/** An error's message, on one short line, with secrets and quoted values taken out. Never its stack, detail or cause. */
export function errorText(error: unknown): string {
  let text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ");
  for (const [pattern, replacement] of RULES) text = text.replace(pattern, replacement);
  return text.slice(0, 300);
}

/** A library's own short code for what went wrong (Postgres: 57014 is a timeout; Node: ECONNREFUSED). Never free text. */
export function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{2,40}$/.test(code) ? code : undefined;
}

/** IDs, counts and fixed words only. Never an argument, a name, an email, a row or a secret. */
export type LogFields = Record<string, string | number | boolean | null | undefined>;

/**
 * Writes one JSON line. `event` is a fixed word, listed in OBSERVABILITY.md.
 * Pass a caught error as `cause`: only its cleaned message is written. The
 * argument is optional, but `undefined` thrown as an error is still recorded.
 */
export function logLine(level: "info" | "warn" | "error", event: string, fields: LogFields, ...cause: [unknown?]): void {
  const line: LogFields = { event };
  for (const [key, value] of Object.entries(fields)) line[key] = typeof value === "string" ? errorText(value) : value;
  if (cause.length > 0) {
    line.error = errorText(cause[0]);
    line.code = errorCode(cause[0]);
  }
  // "info" goes out as console.log, which Workers Logs stores as level "log".
  console[level === "info" ? "log" : level](JSON.stringify(line));
}
