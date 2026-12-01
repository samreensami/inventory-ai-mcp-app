import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const PROTOCOL_VERSION = "2026-07-28";

/** Builds one tools/call request to greet, the way an MCP client would send it. */
function greetRequest(id: number, name: string): Request {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      // The 2026-07-28 spec repeats the method and tool name in headers,
      // and every request carries its own protocol version (there is no handshake).
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": "tools/call",
      "mcp-name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}

// Just the parts of the JSON-RPC response this test reads.
interface GreetResponse {
  id: number;
  result?: {
    isError?: boolean;
    structuredContent?: { greeting?: string };
  };
  error?: { message: string };
}

describe("the server keeps no state between requests", () => {
  it("answers 20 concurrent greet calls, each with its own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all 20 at once, so the requests overlap inside the same Worker.
    const responses = await Promise.all(
      names.map((name, i) => exports.default.fetch(greetRequest(i + 1, name))),
    );

    for (const [i, response] of responses.entries()) {
      const name = names[i];
      expect(response.status).toBe(200);

      const body = (await response.json()) as GreetResponse;
      expect(body.error).toBeUndefined();
      expect(body.id).toBe(i + 1);
      expect(body.result?.isError).toBeFalsy();
      // Exact match: the greeting must name this caller and nobody else.
      expect(body.result?.structuredContent?.greeting).toBe(
        `Hello, ${name}! Welcome to Stockroom's MCP server.`,
      );
    }
  });
});
