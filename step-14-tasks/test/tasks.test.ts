import { introspectWorkflow } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_EVENT } from "../src/reports/message";
import { CONFIRM_KEY, TASKS_EXTENSION } from "../src/reports/task";
import { monthsPeriod } from "../src/tools/generate-sales-report";
import { MCP_URL, type TestUser, addMember, callTool, createUser, removeMember, tokenFor } from "./helpers";
import { ownerSql } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// Step 14: generate_sales_report as an MCP task (the Tasks extension).
// The Workflow really runs in the local engine; the sales fixture has
// 4 orders worth 1010 in 2026.

const PROTOCOL_VERSION = "2026-07-28";
const NOT_FOUND = "Failed to retrieve task: Task not found";

interface RpcBody {
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

/** One JSON-RPC call to /mcp, from a client that declares the Tasks extension. */
async function rpc(token: string, method: string, params: Record<string, unknown>, name?: string): Promise<RpcBody> {
  const response = await exports.default.fetch(
    new Request(MCP_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        "mcp-method": method,
        ...(name !== undefined && { "mcp-name": name }),
        host: "localhost:8787",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } },
          },
        },
      }),
    }),
  );
  return (await response.json()) as RpcBody;
}

const startTask = (token: string, args: Record<string, unknown>) =>
  rpc(token, "tools/call", { name: "generate_sales_report", arguments: args }, "generate_sales_report");
const getTask = (token: string, taskId: string) => rpc(token, "tasks/get", { taskId }, taskId);
const cancelTask = (token: string, taskId: string) => rpc(token, "tasks/cancel", { taskId }, taskId);
const updateTask = (token: string, taskId: string, inputResponses: Record<string, unknown>) =>
  rpc(token, "tasks/update", { taskId, inputResponses }, taskId);

/** Polls tasks/get until the task reaches `status`. */
async function waitForTask(token: string, taskId: string, status: string): Promise<Record<string, unknown>> {
  for (let i = 0; i < 100; i++) {
    const body = await getTask(token, taskId);
    expect(body.error, body.error?.message).toBeUndefined();
    if (body.result?.status === status) return body.result;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`task ${taskId} never reached ${status}`);
}

let owner: TestUser;
let member: TestUser;
let outsider: TestUser;
let ownerToken: string;
let memberToken: string;
let outsiderToken: string;

beforeAll(async () => {
  owner = await createUser("Task company");
  await seedFixture(owner.orgId);
  member = await createUser("Task member");
  outsider = await createUser("Task outsider");
  await addMember(member, owner.orgId, "member");
  ownerToken = await tokenFor(owner);
  memberToken = await tokenFor(member, { orgId: owner.orgId });
  outsiderToken = await tokenFor(outsider);
});

describe("generate_sales_report", () => {
  it("works out the months: [first of from_month, first of the month after to_month)", () => {
    expect(monthsPeriod("2026-01", "2026-12")).toEqual({ from: "2026-01-01", to: "2027-01-01" });
    expect(monthsPeriod("2025-01", "2026-12")).toEqual({ from: "2025-01-01", to: "2027-01-01" });
    expect(monthsPeriod("2026-05", "2026-04")).toContain("after");
    expect(monthsPeriod("2020-01", "2026-12")).toContain("36");
  });

  it("without Tasks: a period over a year is not started until the user confirms (two calls)", async () => {
    const asked = await callTool(memberToken, "generate_sales_report", { from_month: "2025-01", to_month: "2026-12" });
    expect(asked.result?.isError).toBeFalsy();
    expect(asked.result?.content?.[0]?.text).toContain("Nothing was started");
    expect(asked.result?.structuredContent).toBeUndefined();

    const started = await callTool(memberToken, "generate_sales_report", { from_month: "2025-01", to_month: "2026-12", confirm_long_period: true });
    expect((started.result?.structuredContent as { run_id?: string }).run_id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("a report task, start to result", () => {
  it("returns a task handle at once, then tasks/get gives progress and the saved report", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    const created = await startTask(memberToken, { from_month: "2026-01", to_month: "2026-12" });
    expect(created.error).toBeUndefined();
    expect(created.result).toMatchObject({ resultType: "task", status: "working", ttlMs: null });
    const taskId = created.result!.taskId as string;
    // The task ID IS the Workflow instance ID.
    const [instance] = await workflow.get();
    expect(["queued", "running", "waiting", "complete"]).toContain((await (await env.SALES_REPORT.get(taskId)).status()).status);

    await instance!.waitForStepResult({ name: "compute totals" });
    const done = await waitForTask(memberToken, taskId, "completed");
    expect(done.resultType).toBe("complete");
    const result = done.result as { structuredContent: { report: { orders: number; revenue: number } } };
    expect(result.structuredContent.report).toMatchObject({ orders: 4, revenue: 1010 });
  });
});

describe("tenant isolation: a task is its starter's", () => {
  it("another company's task ID gets the same answer as a missing one from tasks/get, tasks/update and tasks/cancel", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    const created = await startTask(memberToken, { from_month: "2025-01", to_month: "2026-12" });
    const taskId = created.result!.taskId as string;
    const [instance] = await workflow.get();
    await instance!.waitForStepResult({ name: "ask for confirmation" });

    const missing = await getTask(outsiderToken, crypto.randomUUID());
    expect(missing.error).toEqual({ code: -32602, message: NOT_FOUND });
    const callers = [
      ["another company", outsiderToken],
      // Same company, different user: still not theirs.
      ["another user", ownerToken],
    ] as const;
    for (const [, token] of callers) {
      for (const body of [
        await getTask(token, taskId),
        await updateTask(token, taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } }),
        await cancelTask(token, taskId),
      ]) {
        expect(body.error).toEqual(missing.error);
        expect(JSON.stringify(body)).not.toContain("2025-01-01");
      }
    }
    // None of those calls touched the task: it still waits for its starter.
    expect((await waitForTask(memberToken, taskId, "input_required")).inputRequests).toHaveProperty(CONFIRM_KEY);
    await cancelTask(memberToken, taskId);
  });
});

describe("input_required and tasks/update", () => {
  it("a period over a year asks for confirmation, and the starter's yes runs the report", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    const created = await startTask(memberToken, { from_month: "2025-01", to_month: "2026-12" });
    const taskId = created.result!.taskId as string;
    const asking = await waitForTask(memberToken, taskId, "input_required");
    const request = (asking.inputRequests as Record<string, { method: string; params: { mode: string; message: string } }>)[CONFIRM_KEY];
    expect(request).toMatchObject({ method: "elicitation/create", params: { mode: "form" } });
    expect(request!.params.message).toContain("more than a year");

    const ack = await updateTask(memberToken, taskId, { [CONFIRM_KEY]: { action: "accept", content: { confirm: true } } });
    expect(ack.error).toBeUndefined();
    const [instance] = await workflow.get();
    await instance!.waitForStepResult({ name: "compute totals" });
    const done = await waitForTask(memberToken, taskId, "completed");
    expect((done.result as { structuredContent: { report: { orders: number } } }).structuredContent.report.orders).toBe(4);
  });

  it("a user removed while the task waits for input: the task is cancelled with the reason", { timeout: 60_000 }, async () => {
    const leaver = await createUser("Task leaver");
    await addMember(leaver, owner.orgId, "member");
    const leaverToken = await tokenFor(leaver, { orgId: owner.orgId });
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    const created = await startTask(leaverToken, { from_month: "2025-01", to_month: "2026-12" });
    const taskId = created.result!.taskId as string;
    await waitForTask(leaverToken, taskId, "input_required");

    // Removed while the question is open. A removed user's own requests are
    // refused at sign-in, so the test delivers the "yes" straight to the
    // Workflow, as if it had been sent just before the removal.
    await removeMember(leaver, owner.orgId);
    const instance = await env.SALES_REPORT.get(taskId);
    await instance.sendEvent({ type: CONFIRM_EVENT, payload: { userId: leaver.userId, requestId: crypto.randomUUID(), accepted: true } });
    const [engine] = await workflow.get();
    await engine!.waitForStatus("complete");

    const [run] = await ownerSql<{ status: string; current_step: string; error: string }>(
      "SELECT status, current_step, error FROM report_runs WHERE run_id = $1",
      [taskId],
    );
    expect(run).toMatchObject({ status: "refused", current_step: "cancelled" });
    expect(run!.error).toContain("no longer a member");
    // Nothing was read for a user who had lost access.
    const [parts] = await ownerSql<{ n: number }>("SELECT count(*)::int AS n FROM report_parts WHERE run_id = $1", [taskId]);
    expect(parts!.n).toBe(0);

    // Back in the company, they see the task as cancelled, with the reason.
    await addMember(leaver, owner.orgId, "member");
    const seen = await waitForTask(leaverToken, taskId, "cancelled");
    expect(seen.statusMessage).toContain("no longer a member");
  });
});

describe("tasks/cancel", () => {
  it("cancelling a task terminates its Workflow run and tasks/get says cancelled", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    const created = await startTask(memberToken, { from_month: "2025-01", to_month: "2026-12" });
    const taskId = created.result!.taskId as string;
    await waitForTask(memberToken, taskId, "input_required");

    const ack = await cancelTask(memberToken, taskId);
    expect(ack.error).toBeUndefined();
    expect(ack.result?.resultType).toBe("complete");

    const [instance] = await workflow.get();
    await instance!.waitForStatus("terminated");
    expect((await (await env.SALES_REPORT.get(taskId)).status()).status).toBe("terminated");
    const cancelled = await waitForTask(memberToken, taskId, "cancelled");
    expect(cancelled.statusMessage).toContain("Cancelled by the person who started the report");

    // A second cancel changes nothing.
    expect((await cancelTask(memberToken, taskId)).error).toBeUndefined();
    expect((await getTask(memberToken, taskId)).result?.status).toBe("cancelled");
  });
});
