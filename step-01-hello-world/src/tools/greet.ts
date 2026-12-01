import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

// The tool's input. The description on each field is read by the model,
// so it says what to pass, not how the code uses it.
const inputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, "name must not be empty")
    .max(100, "name must be 100 characters or fewer")
    .describe("The name of the person to greet, for example \"Ayesha\"."),
});

// The shape of structuredContent, so clients can rely on the result.
const outputSchema = z.object({
  greeting: z.string(),
});

/** Registers the greet tool on one request's server. */
export function registerGreet(server: McpServer): void {
  server.registerTool(
    "greet",
    {
      title: "Greet someone",
      description:
        "Greet a person by name with a short welcome to Stockroom's MCP server. " +
        "Use this when the user asks to say hello to, greet or welcome someone.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true, // changes nothing anywhere
        destructiveHint: false,
        idempotentHint: true, // same name in, same greeting out
        openWorldHint: false, // talks to no outside service
      },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to Stockroom's MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    },
  );
}
