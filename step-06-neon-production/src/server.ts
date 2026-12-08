import { McpServer } from "@modelcontextprotocol/server";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCompareDesigns } from "./tools/compare-designs";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerListCompanyMembers } from "./tools/list-company-members";

// Every list and read result here depends on who is asking, so none of it may
// sit in a shared cache where one company's answer could reach another.
// (The SDK's default is already private; we say it out loud.)
const PRIVATE = { ttlMs: 0, cacheScope: "private" } as const;

/**
 * The factory: builds a brand-new MCP server for ONE request.
 *
 * createMcpHandler calls this on every request, so each request gets its own
 * server and its own registrations. Nothing here is shared between requests:
 * the sales data lives in Neon and sign-in data in D1, which is what lets any
 * copy of the Worker answer any request. Who is calling arrives with each
 * request (ctx.http.authInfo), set by src/index.ts.
 */
export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-06",
      version: "0.5.0",
    },
    {
      cacheHints: {
        "tools/list": PRIVATE,
      },
    },
  );

  // Tools: the model decides when to call them. All three sales tools only
  // read, with fixed SQL, scoped to the caller's company.
  registerDescribeSchema(server);
  registerAnswerBusinessQuestion(server);
  registerCompareDesigns(server);
  registerListCompanyMembers(server);

  return server;
}
