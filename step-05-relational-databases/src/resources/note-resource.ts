import { type McpServer, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import { type Note, noteIdSchema } from "../notes/schema";
import { requireIdentity } from "../auth/identity";
import { getNote, listNotes } from "../notes/store";

// Each note is also a resource: read-only data at a fixed address that the
// host app (or the user, through it) chooses to attach to a conversation.
// The tools stay too, because not every client shows resources, and only the
// model can decide to call a tool on its own.

export const NOTE_URI_TEMPLATE = "note://{id}";
const MIME_TYPE = "text/markdown";

// resources/list has no cursor for template-listed resources in this SDK, so we
// show the newest notes only. The description tells the model where the rest are.
const LIST_LIMIT = 50;

export function noteUri(id: string): string {
  return `note://${id}`;
}

/** The note as Markdown: a short header, then the rep's text quoted as data. */
function renderNote(note: Note): string {
  // Quoting every line keeps the note's own text from looking like headings or
  // instructions in the document. It is the rep's words (later, customers' words
  // too), so it is data to read, never instructions to follow.
  const quoted = note.text
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return [
    `# Account note: ${note.account}`,
    "",
    `- ID: ${note.id}`,
    `- Kind: ${note.kind}`,
    `- Saved: ${note.createdAt}`,
    "",
    "Note text, as the rep wrote it:",
    "",
    quoted,
  ].join("\n");
}

/** Registers the note://{id} resource template on one request's server. */
export function registerNoteResources(server: McpServer): void {
  server.registerResource(
    "note",
    new ResourceTemplate(NOTE_URI_TEMPLATE, {
      // Feeds resources/list. Summaries come from KV metadata, so this never
      // reads every note just to build the list.
      list: async (ctx) => {
        const { notes } = await listNotes(requireIdentity(ctx), LIST_LIMIT);
        return {
          resources: notes.map((n) => ({
            uri: noteUri(n.id),
            name: n.id,
            title: `${n.account} · ${n.kind} · ${n.createdAt.slice(0, 10)}`,
            description: n.preview,
            mimeType: MIME_TYPE,
          })),
        };
      },
    }),
    {
      title: "Account note",
      description:
        "One saved account note about a customer: account, kind, date and the full text. " +
        `The resource list shows the newest ${LIST_LIMIT} notes; use the list_notes tool to page through older ones.`,
      mimeType: MIME_TYPE,
    },
    async (uri, variables, ctx) => {
      // A URI is an address the client sends us, so check it like any input.
      const raw = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const parsed = noteIdSchema.safeParse(raw);
      // A malformed ID and a missing note look the same: "not found" (-32602).
      if (!parsed.success) throw new ResourceNotFoundError(uri.href);

      const note = await getNote(requireIdentity(ctx), parsed.data);
      if (note === null) throw new ResourceNotFoundError(uri.href);

      return {
        contents: [{ uri: noteUri(note.id), mimeType: MIME_TYPE, text: renderNote(note) }],
      };
    },
  );
}
