import { env, exports } from "cloudflare:workers";
import { expect } from "vitest";
import { getAuth } from "../src/auth/auth";
import { SCOPES } from "../src/auth/create-auth";
import { listMemberships } from "../src/auth/memberships";

// Test helpers that go through the REAL auth stack: users are created with
// Better Auth (so the personal-company hook runs), and access tokens are
// signed with the server's own JWT keys, so /mcp verifies them exactly as it
// verifies a token Claude or ChatGPT got through the OAuth flow.

export const BASE_URL = "http://localhost:8787";
export const MCP_URL = `${BASE_URL}/mcp`;

/** The queues this Worker was told about. Events travel on the same two (src/events/message.ts). */
export const { IMPORT_QUEUE, IMPORT_DLQ } = env;

export interface TestUser {
  userId: string;
  email: string;
  /** The personal company created on sign-up. */
  orgId: string;
  /** Where that company's data lives: a new company is always on the shared tier. */
  databaseBinding: string;
}

let counter = 0;

export async function createUser(name = "Test user"): Promise<TestUser> {
  const email = `user${Date.now()}-${counter++}@example.com`;
  const { user } = await getAuth().api.signUpEmail({
    body: { name, email, password: "correct-horse-battery" },
  });
  const memberships = await listMemberships(env.AUTH_DB, user.id);
  if (memberships.length !== 1) throw new Error("expected exactly one personal company after sign-up");
  return { userId: user.id, email, orgId: memberships[0]!.orgId, databaseBinding: "HYPERDRIVE" };
}

/** Adds an existing user to another company with a role, as an admin would. */
export async function addMember(user: TestUser, orgId: string, role: "admin" | "member"): Promise<void> {
  await getAuth().api.addMember({ body: { userId: user.userId, organizationId: orgId, role } });
}

export async function removeMember(user: TestUser, orgId: string): Promise<void> {
  await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
    .bind(user.userId, orgId)
    .run();
}

interface TokenOptions {
  orgId?: string;
  scopes?: readonly string[];
  audience?: string;
}

/** An access token for `user`, in the shape the OAuth flow issues. */
export async function tokenFor(user: TestUser, options: TokenOptions = {}): Promise<string> {
  const auth = getAuth();
  const { baseURL } = await auth.$context;
  const now = Math.floor(Date.now() / 1000);
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        iss: baseURL,
        sub: user.userId,
        aud: options.audience ?? MCP_URL,
        azp: "https://client.example/oauth/client.json",
        scope: (options.scopes ?? SCOPES).join(" "),
        org_id: options.orgId ?? user.orgId,
        iat: now,
        exp: now + 300,
      },
    },
  });
  return token;
}

// ---------------------------------------------------------------------------
// Calling /mcp the way Claude and ChatGPT do.

const PROTOCOL_VERSION = "2026-07-28";

export interface ToolBody {
  result?: {
    isError?: boolean;
    content?: { type: string; text: string }[];
    structuredContent?: Record<string, unknown>;
    tools?: { name: string; annotations?: Record<string, unknown> }[];
  };
  error?: { code: number; message: string };
}

/** POSTs one JSON-RPC request to /mcp, with an optional bearer token. */
export async function postMcp(
  token: string | undefined,
  method: string,
  params: Record<string, unknown> = {},
  name?: string,
  /** The client's capabilities. { elicitation: {} } is a client that can show forms. */
  capabilities: Record<string, unknown> = {},
): Promise<Response> {
  return exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": method,
        ...(name !== undefined && { "mcp-name": name }),
        host: "localhost:8787",
        ...(token !== undefined && { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": capabilities,
          },
        },
      }),
    }),
  );
}

/** POSTs one tools/call to /mcp. */
export function postTool(token: string | undefined, name: string, args: Record<string, unknown> = {}): Promise<Response> {
  return postMcp(token, "tools/call", { name, arguments: args }, name);
}

/** Calls a tool and expects an HTTP 200 (the tool itself may still report an error). */
export async function callTool(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolBody> {
  const response = await postTool(token, name, args);
  expect(response.status).toBe(200);
  return (await response.json()) as ToolBody;
}

/** Step 16: a missing scope is a real HTTP 403 whose header names the scope, and the tool never ran. */
export async function expectMissingScope(response: Response, scope: string): Promise<void> {
  expect(response.status).toBe(403);
  const challenge = response.headers.get("www-authenticate") ?? "";
  expect(challenge).toContain('error="insufficient_scope"');
  expect(/ scope="([^"]*)"/.exec(challenge)?.[1]?.split(" ")).toContain(scope);
  expect(challenge).toContain(`resource_metadata="${BASE_URL}/.well-known/oauth-protected-resource/mcp"`);
}

/** The confirmation_token in a two-call answer (src/confirm/confirm.ts), if there is one. */
export function tokenIn(body: ToolBody): string | undefined {
  return /minutes\): (v1\.\S+)$/.exec(body.result?.content?.[0]?.text ?? "")?.[1];
}

/**
 * Step 16: calls a tool that needs confirming, as a client without forms does
 * after the user says yes. If the first call was refused outright, returns that.
 */
export async function callConfirmed(token: string, name: string, args: Record<string, unknown> = {}): Promise<ToolBody> {
  const first = await callTool(token, name, args);
  const confirmation_token = tokenIn(first);
  return confirmation_token === undefined ? first : callTool(token, name, { ...args, confirmation_token });
}
