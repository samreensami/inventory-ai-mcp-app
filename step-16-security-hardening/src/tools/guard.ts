import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { noteOutcome } from "../audit/call";
import { checkLimit } from "../state/client";
import { requireTenant } from "../tenant/context";
import { outcomeOf } from "./errors";

// Step 16, instruction 6: one wrapper around EVERY tool, so a new tool gets
// the audit log and the AI limit without its author remembering them.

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
      try {
        const limited = AI_TOOLS.has(name) ? await checkLimit(requireTenant(ctx), "ai") : null;
        const result = limited ?? (await handler(...params));
        noteOutcome(ctx, outcomeOf(result));
        return result;
      } catch (error) {
        noteOutcome(ctx, "error");
        throw error;
      }
    });
  server.registerTool = guarded as unknown as typeof server.registerTool;
}
