import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { noteOutcome } from "../audit/call";
import { logLine } from "../log";
import { checkLimit } from "../state/client";
import { requireTenant } from "../tenant/context";
import { inSpan } from "../trace";
import { errorTypeOf, outcomeOf } from "./errors";

// Step 16, instruction 6: one wrapper around EVERY tool, so a new tool gets
// the audit log and the AI limit without its author remembering them.
// Step 17: and a span, with everything the tool does (queries, AI, queue) inside it.

/** Read-only tools that call Workers AI, which costs money each time. (add_policy_document does too, under the stricter write limit.) */
export const AI_TOOLS: ReadonlySet<string> = new Set(["find_products", "search_sales_policy"]);

type AnyHandler = (...params: unknown[]) => unknown;

/** Must run before any tool is registered. */
export function guardTools(server: McpServer): void {
  const register = server.registerTool.bind(server) as (name: string, config: unknown, handler: AnyHandler) => unknown;
  const guarded = (name: string, config: unknown, handler: AnyHandler) =>
    register(name, config, async (...params) => {
      // (args, ctx), or only (ctx) for a tool without arguments.
      const ctx = params.at(-1) as ServerContext;
      const { orgId, userId, requestId } = requireTenant(ctx);
      // The names are ours, from registerTool: never text the caller chose.
      return inSpan(`tool ${name}`, { "tool.name": name, "org.id": orgId, "user.id": userId, "request.id": requestId }, async (span) => {
        try {
          const limited = AI_TOOLS.has(name) ? await checkLimit({ orgId, userId }, "ai") : null;
          const result = limited ?? (await handler(...params));
          const [outcome, errorType] = [outcomeOf(result), errorTypeOf(result)];
          noteOutcome(ctx, outcome, errorType);
          span.set({ "tool.outcome": outcome, "tool.error_type": errorType ?? undefined });
          return result;
        } catch (error) {
          noteOutcome(ctx, "error", "unexpected");
          span.set({ "tool.outcome": "error", "tool.error_type": "unexpected" });
          // The only place that says why: the caller gets a plain failure.
          logLine("error", "tool_crashed", { orgId, userId, requestId, tool: name }, error);
          throw error;
        }
      });
    });
  server.registerTool = guarded as unknown as typeof server.registerTool;
}
