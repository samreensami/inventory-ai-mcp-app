/// <reference types="vite/client" />
// (Vite's types, for import.meta.glob below.)
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { recordAudit } from "../src/audit/audit";
import { getAuth } from "../src/auth/auth";
import { isClosedAuthPath } from "../src/auth/closed-endpoints";
import { createAuth } from "../src/auth/create-auth";
import { errorText } from "../src/log";
import { ownerOf, userStateFor } from "../src/state/client";
import { LIMITS, type LimitKind } from "../src/state/user-state";
import { runAsService } from "../src/tenant/service";
import { BASE_URL, MCP_URL, type TestUser, addMember, callConfirmed, callTool, createUser, postMcp, postTool, removeMember, tokenFor, tokenIn } from "./helpers";
import { ownerSql, withConnectorNoTenant } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// Step 16, instruction 6: the audit log, the limits, secrets that stay
// secret, and the sign-in endpoints that are closed.

interface AuditRow extends Record<string, unknown> {
  actor_kind: string;
  actor_id: string;
  app: string | null;
  action: string;
  outcome: string;
  duration_ms: number;
}

const auditOf = (orgId: string) =>
  ownerSql<AuditRow>(`SELECT actor_kind, actor_id, app, action, outcome, duration_ms FROM audit_log WHERE org_id = $1 ORDER BY id`, [orgId]);

/** The records are written beside the answer, so wait until there are `count`. */
async function waitForAudit(orgId: string, count: number): Promise<string[]> {
  return vi.waitFor(async () => {
    const rows = await auditOf(orgId);
    expect(rows.length).toBe(count);
    return rows.map((r) => `${r.action} ${r.outcome}`);
  }, { timeout: 10_000, interval: 100 });
}

async function company(name: string): Promise<{ user: TestUser; token: string }> {
  const user = await createUser(name);
  await seedFixture(user.orgId);
  return { user, token: await tokenFor(user) };
}

let ip = 1;
/** Signs in through the real endpoint, from its own address, and returns the cookie. */
async function signIn(user: TestUser): Promise<string> {
  const response = await signInFrom(`198.51.100.${ip++}`, user.email, "correct-horse-battery");
  expect(response.status).toBe(200);
  return (response.headers.get("set-cookie") ?? "").split(",").map((c) => c.split(";")[0]!.trim()).join("; ");
}

function signInFrom(address: string, email: string, password: string, forwardedFor = address): Promise<Response> {
  return exports.default.fetch(
    new Request(`${BASE_URL}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE_URL, "cf-connecting-ip": address, "x-forwarded-for": forwardedFor },
      body: JSON.stringify({ email, password }),
    }),
  );
}

afterEach(() => vi.restoreAllMocks());

describe("audit log: one record per tool call (R6)", () => {
  it("says who called what, from which app, and how it ended", async () => {
    const { user, token } = await company("Audit basics");
    await callTool(token, "list_orders", { customer: "Alpha Traders" });
    await waitForAudit(user.orgId, 1);
    const [row] = await auditOf(user.orgId);
    expect(row).toEqual({
      actor_kind: "user",
      actor_id: user.userId,
      app: "https://client.example/oauth/client.json",
      action: "list_orders",
      outcome: "ok",
      duration_ms: expect.any(Number),
    });
  });

  it("records calls that never reached the tool: missing scope, wrong role, bad arguments, unknown tool", async () => {
    const { user, token } = await company("Audit refusals");
    const member = await createUser("Audit member");
    await addMember(member, user.orgId, "member");
    const readOnly = await tokenFor(user, { scopes: ["sales:read"] });

    expect((await postTool(readOnly, "clear_draft")).status).toBe(403);
    await waitForAudit(user.orgId, 1);
    await callTool(await tokenFor(member, { orgId: user.orgId }), "remove_member", { email: user.email });
    await waitForAudit(user.orgId, 2);
    await callTool(token, "create_order", { customer: "Alpha Traders" });
    await waitForAudit(user.orgId, 3);
    await postTool(token, "Alpha Traders; my password is hunter2");
    expect(await waitForAudit(user.orgId, 4)).toEqual(["clear_draft refused", "remove_member refused", "create_order invalid", "unknown invalid"]);
  });

  it("records the question and the answer of a confirmation", async () => {
    const { user, token } = await company("Audit confirm");
    await callTool(token, "add_to_draft", { items: [{ product: "Tea 1kg", quantity: 1 }] });
    await waitForAudit(user.orgId, 1);
    const asked = await callTool(token, "clear_draft");
    await waitForAudit(user.orgId, 2);
    const confirmation_token = tokenIn(asked);
    expect(confirmation_token).toBeDefined();
    await callTool(token, "clear_draft", { confirmation_token });
    await waitForAudit(user.orgId, 3);
    // The draft has something in it again, so only the used confirmation stops this.
    await callTool(token, "add_to_draft", { items: [{ product: "Tea 1kg", quantity: 1 }] });
    await waitForAudit(user.orgId, 4);
    await callTool(token, "clear_draft", { confirmation_token });
    expect(await waitForAudit(user.orgId, 5)).toEqual(["add_to_draft ok", "clear_draft asked", "clear_draft ok", "add_to_draft ok", "clear_draft refused"]);
  });

  it("records an older client, whose answer comes back as a stream", async () => {
    const { user, token } = await company("Audit older client");
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", host: "localhost:8787", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_orders", arguments: {} } }),
      }),
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Alpha Traders");
    expect(await waitForAudit(user.orgId, 1)).toEqual(["list_orders ok"]);
  });

  it("records a caller who hangs up without reading the answer, whichever kind of client", async () => {
    const { user, token } = await company("Audit hang-up");
    await (await postTool(token, "list_orders")).body?.cancel();
    await waitForAudit(user.orgId, 1);
    // Not read and not cancelled either: the record must not wait for it.
    const unread = await exports.default.fetch(
      new Request(MCP_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18", host: "localhost:8787", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_sales_summary", arguments: {} } }),
      }),
    );
    expect(unread.headers.get("content-type")).toContain("text/event-stream");
    expect((await waitForAudit(user.orgId, 2))[1]).toMatch(/^get_sales_summary /);
  });

  it("records cancelling a task, but not lists or polling", async () => {
    const { user, token } = await company("Audit tasks");
    const taskId = crypto.randomUUID();
    await postMcp(token, "tools/list");
    await postMcp(token, "tasks/get", { taskId }, taskId);
    await postMcp(token, "tasks/cancel", { taskId }, taskId);
    expect(await waitForAudit(user.orgId, 1)).toEqual(["tasks/cancel invalid"]);
  });

  it("records work with nobody behind it under the service's name", async () => {
    const { user } = await company("Audit service");
    await runAsService("event-delivery", "markPublished", { orgId: user.orgId, requestId: crypto.randomUUID() }, crypto.randomUUID());
    expect(await auditOf(user.orgId)).toEqual([
      { actor_kind: "service", actor_id: "event-delivery", app: null, action: "markPublished", outcome: "ok", duration_ms: expect.any(Number) },
    ]);
  });

  it("holds no argument, name, email or token, in the table or in the log line", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...parts) => void lines.push(parts.join(" ")));
    const { user, token } = await company("Audit privacy");
    await callTool(token, "list_orders", { customer: "Alpha Traders" });
    await callTool(token, "invite_member", { email: "someone.private@example.com", role: "member" });
    await waitForAudit(user.orgId, 2);
    const everything = JSON.stringify(await ownerSql(`SELECT * FROM audit_log WHERE org_id = $1`, [user.orgId])) + lines.join("\n");
    expect(lines.filter((l) => l.includes('"event":"audit"') && l.includes(user.orgId))).toHaveLength(2);
    for (const secret of ["Alpha Traders", "someone.private", user.email, "Audit privacy", token]) expect(everything).not.toContain(secret);
  });

  it("can only be added to: the Worker's role can't read, change or delete a record", async () => {
    await withConnectorNoTenant(async (client) => {
      for (const sql of ["SELECT * FROM audit_log", "UPDATE audit_log SET outcome = 'ok'", "DELETE FROM audit_log", "TRUNCATE audit_log"]) {
        await expect(client.query(sql), sql).rejects.toThrow(/permission denied/);
      }
    });
  });

  it("can't be written for another company", async () => {
    const [a, b] = [await createUser("Audit A"), await createUser("Audit B")];
    await withConnectorNoTenant(async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [a.orgId]);
      const insert = `INSERT INTO audit_log (org_id, request_id, actor_kind, actor_id, action, outcome, duration_ms)
                      VALUES ($1, gen_random_uuid(), 'user', 'x', 'list_orders', 'ok', 1)`;
      await expect(client.query(insert, [b.orgId])).rejects.toThrow(/row-level security/);
      await client.query("ROLLBACK");
    });
  });

  it("a record that can't be saved never fails the call", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = await createUser("Audit broken");
    const scope = { orgId: user.orgId, databaseBinding: "HYPERDRIVE", requestId: crypto.randomUUID() };
    const record = { actorKind: "user", actorId: user.userId, app: null, action: "x".repeat(100), outcome: "ok", durationMs: 1 } as const;
    await expect(recordAudit(scope, record)).resolves.toBeUndefined();
    expect(await auditOf(user.orgId)).toEqual([]);
  });

  it("refuses several calls in one request, which would count as one", async () => {
    const { token } = await company("Audit batch");
    const one = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_orders", arguments: {} } };
    const response = await exports.default.fetch(
      new Request(MCP_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost:8787", authorization: `Bearer ${token}` },
        body: JSON.stringify([one, { ...one, id: 2 }]),
      }),
    );
    expect(response.status).toBe(400);
  });

  it("refuses an oversized body", async () => {
    const { token } = await company("Audit size");
    const response = await postTool(token, "list_orders", { customer: "x".repeat(4 * 1024 * 1024) });
    expect(response.status).toBe(413);
  });
});

describe("rate limits per person (R9)", () => {
  /** Uses up one of the person's limits, as that many calls in the last moment would. */
  async function useUp(person: { orgId: string; userId: string }, kind: LimitKind): Promise<void> {
    const state = userStateFor(person);
    for (let i = 0; i < LIMITS[kind]; i++) expect((await state.takeSlot(ownerOf(person), kind)).allowed).toBe(true);
  }

  it("requests: the next one gets a 429 with a retry time, whatever it asks for", async () => {
    const { user, token } = await company("Limit requests");
    await useUp(user, "request");
    for (const response of [await postTool(token, "list_orders"), await postMcp(token, "tasks/get", { taskId: "x" }, "x"), await postMcp(token, "tools/list")]) {
      expect(response.status).toBe(429);
      const wait = Number(response.headers.get("retry-after"));
      expect(wait).toBeGreaterThanOrEqual(1);
      expect(wait).toBeLessThanOrEqual(60);
    }
  });

  it("are counted for one person in one company: a colleague, and their other company, go on", async () => {
    const { user } = await company("Limit A");
    const colleague = await createUser("Limit colleague");
    const other = await company("Limit other company");
    await addMember(colleague, user.orgId, "member");
    await addMember(user, other.user.orgId, "member");
    await useUp(user, "request");
    expect((await postTool(await tokenFor(user), "list_orders")).status).toBe(429);
    expect((await postTool(await tokenFor(colleague, { orgId: user.orgId }), "list_orders")).status).toBe(200);
    expect((await postTool(await tokenFor(user, { orgId: other.user.orgId }), "list_orders")).status).toBe(200);
  });

  it("AI searches have their own, lower limit; other reads still work", async () => {
    const { user, token } = await company("Limit AI");
    await useUp(user, "ai");
    for (const [tool, args] of [["find_products", { query: "tea" }], ["search_sales_policy", { question: "refunds" }]] as const) {
      const body = await callTool(token, tool, args);
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toMatch(/at most 30 searches per user per minute.*again in \d+ second/);
      expect(body.result?.structuredContent).toBeUndefined();
    }
    expect((await callTool(token, "list_orders")).result?.isError).toBeFalsy();
    expect(await waitForAudit(user.orgId, 3)).toEqual(expect.arrayContaining(["find_products rate_limited", "search_sales_policy rate_limited", "list_orders ok"]));
  });

  it("sign-in attempts are counted by Cloudflare's address, not one the caller makes up (R12)", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await signInFrom("192.0.2.10", "nobody@example.com", "wrong-password-1", `10.0.0.${i}`)).status);
    expect(statuses).toEqual([401, 401, 401, 429]);
    expect((await signInFrom("192.0.2.11", "nobody@example.com", "wrong-password-1", "10.0.0.0")).status).toBe(401);
  });
});

describe("secrets stay out of code, logs, errors and results (R11)", () => {
  it("errorText takes out passwords, tokens and quoted values, and keeps the useful part", () => {
    const cases: [string, string][] = [
      ["connect failed: postgresql://app:p4ss/w0rd@db.example/neondb", "connect failed: postgresql://[hidden]@db.example/neondb"],
      ["header was Bearer abc.def", "header was Bearer [hidden]"],
      ["bad token eyJhbGciOi.eyJzdWIi.c2ln here", "bad token [hidden] here"],
      [["whsec", "abc123"].join("_") + " rejected", "[hidden] rejected"],
      ['invalid input syntax for type date: "Ali Khan 0300"', 'invalid input syntax for type date: "[hidden]"'],
      ["statement timeout\n  at line 2", "statement timeout at line 2"],
    ];
    for (const [from, to] of cases) expect(errorText(new Error(from))).toBe(to);
    expect(errorText("x".repeat(5000))).toHaveLength(300);
  });

  const sources = import.meta.glob(["../src/**/*.{ts,md}", "../scripts/*.ts", "../widgets/**/*.{ts,tsx}", "../cloudflare.config.ts", "../environments.ts"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;

  it("no source file holds a secret value", () => {
    expect(Object.keys(sources).length).toBeGreaterThan(80);
    const SECRET = /postgres(ql)?:\/\/[^:@/\s]+:[^@\s]{6,}@(?!localhost)|\bnpg_\w{8,}|\bwhsec_[\w+/=]{20,}|\bcfut_\w{10,}|BEGIN (RSA |EC )?PRIVATE KEY|\bsk_(live|test)_\w{8,}/;
    // Only the file names are shown if this fails, never what matched.
    expect(Object.entries(sources).filter(([, text]) => SECRET.test(text)).map(([file]) => file)).toEqual([]);
  });

  it("no log line in the Worker prints an error, a stack or the environment as it is", () => {
    let calls = 0;
    for (const [file, text] of Object.entries(sources)) {
      if (!file.startsWith("../src/") || file === "../src/log.ts") continue;
      // Step 17: logLine() is the only way to write a line, and it cleans the error it is given.
      expect(text, file).not.toMatch(/\bconsole\b/);
      for (const call of text.match(/logLine\([\s\S]*?\);/g) ?? []) {
        calls++;
        expect(call, file).not.toMatch(/error\.(message|stack|detail|cause)|String\(error\)|\benv\b|\btoken\b|secret/i);
      }
    }
    expect(calls).toBeGreaterThan(20);
  });

  it("the webhook secret is on the person's own page, never in the chat or the logs", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error"] as const) vi.spyOn(console, level).mockImplementation((...parts) => void lines.push(parts.join(" ")));
    const { user, token } = await company("Webhook owner");
    const realFetch = globalThis.fetch;
    // DNS over HTTPS says the host is public; nothing else leaves the test.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
      String(input instanceof Request ? input.url : input).startsWith("https://cloudflare-dns.com/")
        ? Response.json({ Status: 0, Answer: [{ type: 1, data: "93.184.216.34" }] })
        : realFetch(input, init),
    );
    const body = await callConfirmed(token, "subscribe_to_events", { events: ["order.created"], webhook_url: "https://hooks.example.com/in" });
    expect(body.result?.structuredContent?.webhook_secret_page).toBe(`${BASE_URL}/webhook-secrets`);

    const page = async (cookie?: string) => (await exports.default.fetch(new Request(`${BASE_URL}/webhook-secrets`, { headers: cookie ? { cookie } : {} }))).text();
    const own = await page(await signIn(user));
    const secret = /whsec_[^<]+/.exec(own)?.[0]?.replaceAll("&#43;", "+");
    expect(secret?.length).toBeGreaterThan(30);
    expect(own).toContain("https://hooks.example.com/in");

    // Not in any result, nor in the listing, nor in a log line.
    const listed = await callTool(token, "list_recent_events");
    for (const text of [JSON.stringify(body), JSON.stringify(listed), lines.join("\n")]) expect(text).not.toContain("whsec_");

    // Nobody else sees it: signed out, or an admin of the same company.
    const colleague = await createUser("Webhook colleague");
    await addMember(colleague, user.orgId, "admin");
    expect(await page()).not.toContain("whsec_");
    expect(await page(await signIn(colleague))).not.toContain("whsec_");

    // Nor the owner, once they have left the company.
    const cookie = await signIn(user);
    await removeMember(user, user.orgId);
    expect(await page(cookie)).not.toContain("whsec_");
  });

  it("a failed sign-in logs no email address", async () => {
    const lines: string[] = [];
    for (const level of ["log", "warn", "error", "info"] as const) vi.spyOn(console, level).mockImplementation((...parts) => void lines.push(JSON.stringify(parts)));
    expect((await signInFrom("192.0.2.77", "typed.by.mistake@example.com", "my-secret-pass")).status).toBe(401);
    expect(lines.join("\n")).not.toMatch(/typed\.by\.mistake|my-secret-pass/);
  });
});

describe("closed sign-in endpoints (R10)", () => {
  let admin: TestUser;
  let member: TestUser;
  let cookie: string;
  beforeAll(async () => {
    admin = await createUser("Closed admin");
    member = await createUser("Closed member");
    await addMember(member, admin.orgId, "member");
    cookie = await signIn(admin);
  });

  const call = (path: string, body: unknown) =>
    exports.default.fetch(
      new Request(`${BASE_URL}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: BASE_URL, cookie }, body: JSON.stringify(body) }),
    );

  it("a stolen admin session can't invite, promote or remove anyone there", async () => {
    const [row] = (await env.AUTH_DB.prepare('SELECT "id" FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(member.userId, admin.orgId).all<{ id: string }>()).results;
    const organizationId = admin.orgId;
    const attempts: [string, unknown][] = [
      ["invite-member", { email: "attacker@evil.example", role: "admin", organizationId }],
      ["update-member-role", { memberId: row!.id, role: "admin", organizationId }],
      ["remove-member", { memberIdOrEmail: member.email, organizationId }],
      ["delete", { organizationId }],
      ["create", { name: "New", slug: "new-company" }],
    ];
    for (const [path, body] of attempts) expect((await call(`/api/auth/organization/${path}`, body)).status, path).toBe(404);
    const { results } = await env.AUTH_DB.prepare('SELECT "role" FROM "member" WHERE "organizationId" = ? ORDER BY "role"').bind(organizationId).all();
    expect(results).toEqual([{ role: "admin" }, { role: "member" }]);
    const { results: invited } = await env.AUTH_DB.prepare('SELECT 1 FROM "invitation" WHERE "organizationId" = ?').bind(organizationId).all();
    expect(invited).toEqual([]);
  });

  it("spelling the path differently doesn't help", () => {
    for (const path of ["//remove-member", "/remove-member/", "/Remove-Member", "/%72emove-member", "/set-active/x", ""]) {
      expect(isClosedAuthPath(`/api/auth/organization${path}`), path).toBe(true);
    }
    expect(isClosedAuthPath("/api/auth//organization/remove-member")).toBe(true);
    expect(isClosedAuthPath("/api/auth/%6Frganization/remove-member")).toBe(true);
  });

  it("the three our pages use, and sign-in itself, stay open", async () => {
    for (const path of ["set-active", "accept-invitation", "reject-invitation"]) expect(isClosedAuthPath(`/api/auth/organization/${path}`)).toBe(false);
    expect(isClosedAuthPath("/api/auth/sign-in/email")).toBe(false);
    expect((await call("/api/auth/organization/set-active", { organizationId: admin.orgId })).status).toBe(200);
  });
});

describe("rotating BETTER_AUTH_SECRET, as SECURITY.md describes (last: it replaces this file's signing keys)", () => {
  it("needs the old signing keys deleted, and then old tokens stop working", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = await createUser("Rotation");
    // Valid for an hour, like a real one.
    const now = Math.floor(Date.now() / 1000);
    const claims = { iss: (await getAuth().$context).baseURL, sub: user.userId, aud: MCP_URL, azp: "https://client.example/oauth/client.json", scope: "sales:read", org_id: user.orgId, iat: now, exp: now + 3600 };
    const { token: oldToken } = await getAuth().api.signJWT({ body: { payload: claims } });
    expect((await postMcp(oldToken, "tools/list")).status).toBe(200);

    const rotated = createAuth({ db: env.AUTH_DB, baseURL: BASE_URL, secret: "a-new-test-only-secret-not-used-anywhere-else-1" });
    const sign = () => rotated.api.signJWT({ body: { payload: { sub: user.userId } } });
    await expect(sign()).rejects.toThrow(); // The keys in D1 are encrypted with the old secret.
    await env.AUTH_DB.prepare('DELETE FROM "jwks"').run();
    expect((await sign()).token).toMatch(/^eyJ/);
    // A running Worker remembers the public keys for 5 minutes, so the old token lasts that much longer...
    expect((await postMcp(oldToken, "tools/list")).status).toBe(200);
    // ...and no more. (A redeploy starts new Workers, which ends it at once.)
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 5 * 60_000 + 1000 });
    try {
      expect((await postMcp(oldToken, "tools/list")).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });
});
