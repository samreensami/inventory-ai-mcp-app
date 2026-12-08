import { z } from "zod";

// One Zod schema per shape: it gives the TypeScript type, the runtime check
// and the JSON Schema the model reads. The .describe() text is for the model.

export const NOTE_KINDS = ["call", "meeting", "email", "follow_up", "general"] as const;

export const noteIdSchema = z
  .string()
  .regex(
    /^note_[0-9a-f-]{36}$/,
    "id must be a note ID like note_ followed by a UUID. Use list_notes to find it",
  )
  .describe("The note's ID, for example \"note_3f2b…\" from list_notes or create_note.");

export const noteKindSchema = z
  .enum(NOTE_KINDS)
  .describe("What kind of contact this note records.");

export const noteSchema = z.object({
  id: z.string(),
  account: z.string(),
  kind: z.enum(NOTE_KINDS),
  text: z.string(),
  createdAt: z.string(),
});
export type Note = z.infer<typeof noteSchema>;

export const noteSummarySchema = z.object({
  id: z.string(),
  account: z.string(),
  kind: z.enum(NOTE_KINDS),
  createdAt: z.string(),
  preview: z.string(),
});
export type NoteSummary = z.infer<typeof noteSummarySchema>;
