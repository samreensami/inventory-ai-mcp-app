// Reading a tool result inside a widget. The same shape arrives from the host
// (ontoolresult) and from our own calls back to the server (callServerTool).

export interface ToolResultLike {
  isError?: boolean;
  content?: { type: string; text?: string }[];
  /** Unknown until checked: a widget never trusts its shape. */
  structuredContent?: unknown;
}

/** The structured result as an object, or null when it isn't one. */
export function structuredOf(result: ToolResultLike): Record<string, unknown> | null {
  const data = result.structuredContent;
  return typeof data === "object" && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
}

/** The result's text: the tool's summary, or its error message. */
export function textOf(result: ToolResultLike): string {
  return (result.content ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n")
    .trim();
}

/** The error message to show, or null when the call worked. */
export function errorOf(result: ToolResultLike): string | null {
  if (!result.isError) return null;
  return textOf(result) || "The tool reported an error without a message.";
}
