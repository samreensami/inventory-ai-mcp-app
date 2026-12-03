// ⚠️ A DELIBERATELY POOR TOOL, kept only for comparison (see ../../tool-design-comparison.md).
// It is NOT registered in src/server.ts, so it never reaches Claude or ChatGPT.
// The good version is src/tools/create-note.ts. Everything wrong here is on purpose:
//
// - "save": a vague name. Save what? A search for "note" or "account" never finds it.
// - no title and no description: the model must guess what it does and when to use it.
// - loose schema: every field optional, any length, cryptic names (a, b, t), no
//   .describe(), and t is any string instead of a fixed list of kinds.
// - no outputSchema and no structuredContent: the model gets only "ok".
// - no annotations: the host has to assume the worst about side effects.
// - it throws instead of returning a tool error the model can act on.

import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

export function registerBadCreateNote(server: McpServer): void {
  server.registerTool(
    "save",
    {
      inputSchema: z.object({
        a: z.string().optional(),
        b: z.string().optional(),
        t: z.string().optional(),
      }),
    },
    async ({ a, b, t }) => {
      if (!b) throw new Error("bad input");
      const id = crypto.randomUUID();
      await env.NOTES.put(id, JSON.stringify({ a, b, t }));
      // No ID returned, so the model can't refer to the note it just saved.
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
