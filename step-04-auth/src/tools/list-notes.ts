import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireIdentity } from "../auth/identity";
import { noteSummarySchema } from "../notes/schema";
import { listNotes } from "../notes/store";
import { RETRY_READ, storageError, toolError } from "./errors";

const inputSchema = z.object({
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("How many notes to return, 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe(
      "The nextCursor from a previous list_notes call, to get the next page. " +
        "Leave it out for the first page.",
    ),
});

const outputSchema = z.object({
  notes: z.array(noteSummarySchema),
  nextCursor: z.string().optional(),
});

/** Registers the list_notes tool on one request's server. */
export function registerListNotes(server: McpServer): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        "List saved account notes about customers, newest first, with a short preview of each. " +
        "Use this to browse or look through notes, or to find a note's ID. " +
        "To read one note in full, use get_note. Returns up to `limit` notes and a nextCursor when there are more.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ limit, cursor }, ctx) => {
      const identity = requireIdentity(ctx);
      let page;
      try {
        page = await listNotes(identity, limit, cursor);
      } catch {
        // KV rejects a cursor it did not issue. Only blame the cursor if one
        // was sent; otherwise the store itself failed.
        if (cursor !== undefined) {
          return toolError(
            "That cursor is not valid. Call list_notes again without a cursor to start from the first page.",
          );
        }
        return storageError("list the notes", RETRY_READ);
      }

      const lines = page.notes.map(
        (n) => `- ${n.id} · ${n.account} · ${n.kind} · ${n.createdAt}: ${n.preview}`,
      );
      // An empty page after a cursor means "no more notes", not "no notes at all".
      // (A made-up or stale cursor can also land here, so say how to start over.)
      const empty =
        cursor === undefined
          ? "No notes saved yet."
          : "No more notes after this cursor. To see notes from the start, call list_notes without a cursor.";
      const summary =
        page.notes.length === 0
          ? empty
          : `${page.notes.length} note(s)${page.nextCursor ? " (more available: pass nextCursor)" : ""}:\n${lines.join("\n")}`;

      return {
        content: [{ type: "text", text: summary }],
        structuredContent: page,
      };
    },
  );
}
