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
 * KV failed. The message names no internals, and the next step depends on the
 * tool: a read can simply be retried, but a write may have half finished, so
 * the model should check with list_notes before trying again.
 */
export function storageError(action: string, nextStep: string): ToolError {
  return toolError(`Could not ${action} because the notes store did not respond. ${nextStep}`);
}

export const RETRY_READ = "Try the same call again in a moment.";
export const CHECK_BEFORE_RETRY =
  "It may or may not have finished, so call list_notes to check before trying again.";
