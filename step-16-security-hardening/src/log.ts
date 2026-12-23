// Step 16, instruction 6: what an error may say in the logs.
//
// Our own log lines hold IDs and fixed words. An error's message comes from
// somewhere else (Postgres, a fetch, a library), and can repeat what it was
// given: a connection string with its password, a token, or the exact value
// a customer typed. So every caught error goes through here on its way to a log.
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
