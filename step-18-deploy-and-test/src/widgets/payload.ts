// Payload budget for tool results that a widget renders.
//
// Hosts cap the size of a tool result (claude.ai and Claude Desktop at about
// 150,000 characters). Past the cap a host swaps the result for a pointer, the
// widget gets something it can't read, and the user sees an error with no hint
// that size was the cause. So we keep each result's structured part well
// under the cap, and the tools page or limit their results to stay there.

export const MAX_STRUCTURED_CHARS = 100_000;

/** The size of a structured result as it will be sent (JSON text). */
export function structuredSize(value: unknown): number {
  return JSON.stringify(value).length;
}

export function fitsBudget(value: unknown): boolean {
  return structuredSize(value) <= MAX_STRUCTURED_CHARS;
}
