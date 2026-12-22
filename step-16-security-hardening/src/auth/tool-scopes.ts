import { type ScopeChallengeHandler, requireScopes } from "@modelcontextprotocol/server";
import { requireTenant } from "../tenant/context";
import { SCOPES } from "./create-auth";

// Step 16: the scope each tool needs, checked before the tool runs.
//
// Every tool that changes something, or shows admin-only data, declares
//   scopeChallenge: needsScope("sales:write")
// next to its input schema. If the connection wasn't granted that scope, the
// SDK answers HTTP 403 with a WWW-Authenticate header naming the scopes, and
// never calls the tool. Claude reads that header, asks the person for the
// extra permission and tries the same call again (MCP's step-up flow).
//
// What the SDK's requireScopes checks: that the scopes in the VERIFIED token
// include every scope we name, spelled exactly the same. That is all.
// What it leaves to us:
//   * the token itself (signature, issuer, audience, expiry): src/index.ts;
//   * the person: their membership and role, read from D1 on every request.
//     A scope limits the APP; the role limits the PERSON, and only the
//     database knows if they were demoted a minute ago;
//   * the data: which company's rows (forTenant and row-level security);
//   * tasks/get, tasks/update and tasks/cancel, which are not tools, so
//     src/tools/report-tasks.ts checks for itself.
//
// Read-only tools declare nothing: they need sales:read, and src/index.ts
// already refuses every request without it. test/tool-scopes.test.ts lists
// every tool with its scope, so a new tool can't be added without deciding.

export type ToolScope = Exclude<(typeof SCOPES)[number], "sales:read">;

const WHY: Record<ToolScope, string> = {
  "sales:write": "This tool changes company data, which this connection has not been allowed to do",
  "company:admin": "This tool manages the company, which this connection has not been allowed to do",
};

export function needsScope(scope: ToolScope): ScopeChallengeHandler {
  const missing = requireScopes("sales:read", scope);
  return async (context) => {
    if (!(await missing(context))) return undefined;
    const tenant = requireTenant({ http: context });
    // A member can't use an admin tool whatever they consent to. Don't send
    // them to a consent screen for nothing: the tool itself refuses by role.
    if (scope === "company:admin" && tenant.role !== "admin") return undefined;
    // Name what the connection already has too: clients don't reliably carry
    // scopes from an earlier step-up into the next one.
    const [first, ...rest] = SCOPES.filter((s) => s === "sales:read" || s === scope || tenant.scopes.includes(s));
    return { scopes: [first!, ...rest], errorDescription: WHY[scope] };
  };
}
