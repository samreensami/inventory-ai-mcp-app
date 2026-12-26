import type { ErrorType, Outcome } from "../audit/call";
import { RecoverableError } from "../db/tenant";

// Tool errors the model can act on. We return them as results with
// isError: true instead of throwing, because a thrown error reaches the model
// as an opaque failure with no hint about what to do next.

type ToolError = {
  isError: true;
  content: { type: "text"; text: string }[];
};

// Step 16: how the audit log should describe each error. Kept beside the
// result, not in it, so nothing extra is sent to the client.
const OUTCOME_OF = new WeakMap<object, { outcome: Outcome; errorType: ErrorType | null }>();

/** An error the caller can fix (the default), or one that isn't an "error" for the audit log: refused, declined... */
export function toolError(text: string, outcome: Outcome = "error", errorType: ErrorType = "input"): ToolError {
  const result: ToolError = { isError: true, content: [{ type: "text", text }] };
  OUTCOME_OF.set(result, { outcome, errorType: outcome === "error" ? errorType : null });
  return result;
}

/** Step 17: something the server depends on failed. `part` tells the log which, so nobody has to guess from the text. */
export function outage(part: Exclude<ErrorType, "input" | "unexpected">, text: string): ToolError {
  return toolError(text, "error", part);
}

/** How a tool's result is recorded in the audit log. */
export function outcomeOf(result: unknown): Outcome {
  if (typeof result !== "object" || result === null) return "ok";
  const known = OUTCOME_OF.get(result);
  if (known) return known.outcome;
  const { isError, resultType } = result as { isError?: boolean; resultType?: string };
  if (resultType === "input_required") return "asked";
  return isError ? "error" : "ok";
}

/** Which part failed, for a result whose outcome is "error"; null for any other. */
export function errorTypeOf(result: unknown): ErrorType | null {
  if (outcomeOf(result) !== "error") return null;
  return OUTCOME_OF.get(result as object)?.errorType ?? "unexpected";
}

/**
 * The sales database (Neon) failed during a read. The message names no
 * internals: no SQL, no connection string, no stack. A read changes nothing,
 * so retrying is always safe.
 */
export function databaseError(action: string): ToolError {
  return outage("database", `Could not ${action} because the sales database did not respond. ${RETRY_READ}`);
}

/**
 * Turns an error from forTenant() into a tool result: a RecoverableError's
 * own message (written for the model), or the safe "did not respond" one.
 */
export function readFailure(error: unknown, action: string): ToolError {
  if (error instanceof RecoverableError) return toolError(error.message);
  return databaseError(action);
}

/** The token was granted without a scope this tool needs (book lesson 18.7). */
export function missingScope(scope: string, action: string): ToolError {
  return toolError(
    `Forbidden (403): this connection was not granted the "${scope}" scope, so it can't ${action}. ` +
      "The user has to allow that permission when the app asks for it.",
    "refused",
  );
}

/** The caller's role in their company is too low (book lesson 18.7). */
export function forbidden(text: string): ToolError {
  return toolError(`Forbidden (403): ${text}`, "refused");
}

export const RETRY_READ = "Try the same call again in a moment.";

/** Said when the caller's company has no sales rows yet, so the model doesn't report "zero" as a fact. */
export const NO_DATA_HINT =
  "The user's company has no sales data loaded yet, so there is nothing to report. " +
  "Tell the user, and suggest a company admin loads the sample data (the step's db:seed script).";
