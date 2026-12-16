import { RecoverableError } from "../db/tenant";

// Tool errors the model can act on. We return them as results with
// isError: true instead of throwing, because a thrown error reaches the model
// as an opaque failure with no hint about what to do next.

type ToolError = {
  isError: true;
  content: { type: "text"; text: string }[];
};

export function toolError(text: string): ToolError {
  return { isError: true, content: [{ type: "text", text }] };
}

/**
 * The sales database (Neon) failed during a read. The message names no
 * internals: no SQL, no connection string, no stack. A read changes nothing,
 * so retrying is always safe.
 */
export function databaseError(action: string): ToolError {
  return toolError(`Could not ${action} because the sales database did not respond. ${RETRY_READ}`);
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
      "Reconnect the server and allow that permission on the consent screen.",
  );
}

/** The caller's role in their company is too low (book lesson 18.7). */
export function forbidden(text: string): ToolError {
  return toolError(`Forbidden (403): ${text}`);
}

export const RETRY_READ = "Try the same call again in a moment.";

/** Said when the caller's company has no sales rows yet, so the model doesn't report "zero" as a fact. */
export const NO_DATA_HINT =
  "The user's company has no sales data loaded yet, so there is nothing to report. " +
  "Tell the user, and suggest a company admin loads the sample data (the step's db:seed script).";
