import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { hasScope, requireIdentity } from "../auth/identity";
import type { NotesChanged } from "../notes/events";
import { noteKindSchema, noteSchema } from "../notes/schema";
import { createNote } from "../notes/store";
import { CHECK_BEFORE_RETRY, missingScope, storageError } from "./errors";

const inputSchema = z.object({
  account: z
    .string()
    .trim()
    .min(1, "account must not be empty")
    .max(100, "account must be 100 characters or fewer")
    .describe("The customer the note is about, for example \"Karachi Foods\"."),
  kind: noteKindSchema.default("general"),
  text: z
    .string()
    .trim()
    .min(1, "text must not be empty")
    .max(2000, "text must be 2000 characters or fewer")
    .describe("The note itself, in the rep's words."),
});

/** Registers the create_note tool on one request's server. */
export function registerCreateNote(server: McpServer, notesChanged: NotesChanged): void {
  server.registerTool(
    "create_note",
    {
      title: "Save an account note",
      description:
        "Save a new account note about a customer, such as a call, a meeting, an email or a follow-up to do. " +
        "Returns the new note with its ID. Each call saves a separate note; it does not change existing notes.",
      inputSchema,
      outputSchema: noteSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false, // calling twice saves two notes
        openWorldHint: false,
      },
    },
    async ({ account, kind, text }, ctx) => {
      const identity = requireIdentity(ctx);
      if (!hasScope(identity, "notes:write")) return missingScope("notes:write", "save notes");
      let note;
      try {
        note = await createNote(identity, { account, kind, text });
      } catch {
        return storageError("save the note", CHECK_BEFORE_RETRY);
      }
      // Only after the write succeeded: the resource list really has changed.
      notesChanged();
      return {
        content: [{ type: "text", text: `Saved note ${note.id} for ${note.account}.` }],
        structuredContent: note,
      };
    },
  );
}
