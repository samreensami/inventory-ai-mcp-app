import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireIdentity } from "../auth/identity";
import { noteIdSchema, noteSchema } from "../notes/schema";
import { getNote } from "../notes/store";
import { RETRY_READ, storageError, toolError } from "./errors";

const inputSchema = z.object({ id: noteIdSchema });

/** Registers the get_note tool on one request's server. */
export function registerGetNote(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Get one account note",
      description:
        "Get one account note in full by its ID: the customer, the kind of contact, the full text and when it was saved. " +
        "Use this when you already have the note's ID. If you don't, call list_notes first to find it.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      const identity = requireIdentity(ctx);
      let note;
      try {
        note = await getNote(identity, id);
      } catch {
        return storageError("read the note", RETRY_READ);
      }
      if (!note) {
        return toolError(`No note with ID ${id}. Use list_notes to see valid note IDs.`);
      }

      return {
        content: [
          {
            type: "text",
            text: `${note.account} (${note.kind}, ${note.createdAt}):\n${note.text}`,
          },
        ],
        structuredContent: note,
      };
    },
  );
}
