import { McpServer } from "@modelcontextprotocol/server";
import type { NotesChanged } from "./notes/events";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/note-resource";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

/**
 * The factory: builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this on every request, so each request gets its own
 * server and its own registrations. Nothing here is shared between requests:
 * the notes live in Workers KV (see src/notes/store.ts), which is what lets any
 * copy of the Worker answer any request. `notesChanged` is only a function that
 * tells listening clients to refresh; it holds no data.
 */
export function createServer(notesChanged: NotesChanged): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.4.0",
  });

  // Tools: the model decides when to call them.
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, notesChanged);
  registerDeleteNote(server, notesChanged);

  // Resources: the host app or user decides what to attach.
  registerNoteResources(server);

  // Prompts: the user decides when to run them.
  registerSummarizeNotes(server);

  return server;
}
