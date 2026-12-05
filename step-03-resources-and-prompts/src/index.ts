import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler keeps no request data:
// on every request it calls the factory to build a fresh MCP server.
// We pass a factory, never a server we built ahead of time.
const mcpHandler = createMcpHandler(() => createServer(notesChanged), { route: "/mcp" });

// After a note is saved or deleted, tell clients to re-run resources/list.
// notify publishes notifications/resources/list_changed to every
// subscriptions/listen stream that this handler is holding open right now,
// in this Worker instance. Clients with no open stream simply refresh later.
function notesChanged(): void {
  mcpHandler.notify.resourcesChanged();
}

// The Worker entry point. It is an object with fetch(), not the handler itself,
// because Wrangler treats a default-exported function as a different kind of entry point.
export default {
  async fetch(request, env, ctx): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/mcp") {
      return mcpHandler(request, env, ctx);
    }

    // A friendly hint for anyone who opens the Worker's URL in a browser.
    if (pathname === "/") {
      return new Response("MCP server is at /mcp\n", {
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    return new Response("Not found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  },
} satisfies ExportedHandler<Env>;
