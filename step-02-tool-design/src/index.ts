import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler keeps no request data:
// on every request it calls createServer() to build a fresh MCP server.
// We pass the factory itself, never a server we built ahead of time.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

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
