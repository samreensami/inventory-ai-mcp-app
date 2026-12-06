import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { hasScope, requireIdentity } from "../auth/identity";
import type { NotesChanged } from "../notes/events";
import { noteIdSchema } from "../notes/schema";
import { deleteNote } from "../notes/store";
import { CHECK_BEFORE_RETRY, missingScope, storageError, toolError } from "./errors";

const inputSchema = z.object({ id: noteIdSchema });

const outputSchema = z.object({
  deleted: z.literal(true),
  id: z.string(),
});

/** Registers the delete_note tool on one request's server. */
export function registerDeleteNote(server: McpServer, notesChanged: NotesChanged): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete an account note",
      description:
        "Permanently delete one account note by its ID. This cannot be undone. " +
        "If you don't have the note's ID, use list_notes first to find it.",
      inputSchema,
      outputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true, // hosts ask the user before running it
        idempotentHint: true, // deleting twice leaves the same result
        openWorldHint: false,
      },
    },
    async ({ id }, ctx) => {
      const identity = requireIdentity(ctx);
      if (!hasScope(identity, "notes:write")) return missingScope("notes:write", "delete notes");
      let deleted;
      try {
        deleted = await deleteNote(identity, id);
      } catch {
        return storageError("delete the note", CHECK_BEFORE_RETRY);
      }
      if (!deleted) {
        return toolError(
          `No note with ID ${id}, so nothing was deleted. Use list_notes to see valid note IDs.`,
        );
      }

      // Only when a note was really removed; a miss changes nothing.
      notesChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { deleted: true as const, id },
      };
    },
  );
}
