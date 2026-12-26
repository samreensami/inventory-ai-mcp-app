import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_KEY, TASKS_EXTENSION } from "../../src/reports/task";
import { type TestUser, addMember, callTool, createUser, postMcp, removeMember, tokenFor } from "../helpers";
import { ownerSql } from "../owner-db";
import { seedFixture } from "../sales-fixture";

// Step 17, integration group 6: a report that can't be finished. The person
// must read "failed" and why, in the tool and in the task, never "running" forever.

let owner: TestUser;
let token: string;

beforeAll(async () => {
  owner = await createUser("Report failure company");
  await seedFixture(owner.orgId);
  token = await tokenFor(owner);
});

type Rpc = { result?: Record<string, unknown>; error?: { code: number; message: string } };
const rpc = async (method: string, params: Record<string, unknown>, name: string, as = token) =>
  (await (await postMcp(as, method, params, name, { extensions: { [TASKS_EXTENSION]: {} } })).json()) as Rpc;
const startTask = async (args: Record<string, unknown>, as = token) => {
  const body = await rpc("tools/call", { name: "generate_sales_report", arguments: args }, "generate_sales_report", as);
  return body.result!.taskId as string;
};
const getTask = async (taskId: string) => (await rpc("tasks/get", { taskId }, taskId)).result!;
const answer = (taskId: string, response: unknown) => rpc("tasks/update", { taskId, inputResponses: { [CONFIRM_KEY]: response } }, taskId);
const run = async (runId: string) =>
  ((await callTool(token, "get_report_status", { run_id: runId })).result?.structuredContent as { run: { status: string; error: string; report: unknown } }).run;

const savedReports = async (runId: string) => ownerSql("SELECT 1 FROM reports WHERE org_id = $1 AND run_id = $2", [owner.orgId, runId]);

describe("a step that fails every time", () => {
  it.each([
    ["read orders page 1", "The sales database did not respond.", "The sales database did not respond."],
    ["compute totals", "TypeError: secret detail postgres://x", "A step of the report failed after several tries."],
  ])("%s: the tool and the task both say failed, and why", { timeout: 60_000 }, async (step, thrown, shown) => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    await workflow.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: step }, new Error(thrown));
    });
    const taskId = await startTask({ from_month: "2026-01", to_month: "2026-12" });
    const [instance] = await workflow.get();
    await instance!.waitForStatus("errored");

    const status = await run(taskId);
    expect(status.status).toBe("failed");
    expect(status.error).toContain(shown);
    expect(status.error).toContain("Start a new report");
    expect(status.report).toBeNull();
    const task = await getTask(taskId);
    expect(task).toMatchObject({ status: "failed", error: { message: status.error } });
    expect(JSON.stringify([status, task])).not.toContain("secret detail");
    expect(await savedReports(taskId)).toHaveLength(0);
  });

  it("a new report started afterwards works", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    await startTask({ from_month: "2026-01", to_month: "2026-12" });
    const [instance] = await workflow.get();
    expect(await instance!.waitForStepResult({ name: "compute totals" })).toEqual({ orders: 4, revenue: 1010 });
  });
});

describe("saying no to a long report", () => {
  it.each([
    ["declines", { action: "decline" }],
    ["sends the form with the box unticked", { action: "accept", content: { confirm: false } }],
    ["sends the text 'true', which isn't a yes", { action: "accept", content: { confirm: "true" } }],
  ])("the person %s: cancelled, and no order is read", { timeout: 60_000 }, async (_what, response) => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    const taskId = await startTask({ from_month: "2025-01", to_month: "2026-12" });
    const [instance] = await workflow.get();
    await instance!.waitForStepResult({ name: "ask for confirmation" });
    await answer(taskId, response);
    await instance!.waitForStatus("complete");
    const task = await getTask(taskId);
    expect(task).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("You chose not to") });
    expect(await savedReports(taskId)).toHaveLength(0);
  });

  it("nobody answers for a day: cancelled, with the reason", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    await workflow.modifyAll((m) => m.forceEventTimeout({ name: "wait for confirmation" }));
    const taskId = await startTask({ from_month: "2025-01", to_month: "2026-12" });
    const [instance] = await workflow.get();
    await instance!.waitForStatus("complete");
    expect(await getTask(taskId)).toMatchObject({ status: "cancelled", statusMessage: expect.stringContaining("No answer") });
  });
});

it("the starter is removed while the report is being built: refused, and nothing is saved", { timeout: 60_000 }, async () => {
  const leaver = await createUser("Report leaver");
  await addMember(leaver, owner.orgId, "member");
  await using workflow = await introspectWorkflow(env.SALES_REPORT);
  await workflow.modifyAll((m) => m.mockStepError({ name: "compute totals" }, new Error("The sales database did not respond."), 1));
  const taskId = await startTask({ from_month: "2026-01", to_month: "2026-12" }, await tokenFor(leaver, { orgId: owner.orgId }));
  const [instance] = await workflow.get();
  await instance!.waitForStepResult({ name: "read orders page 1" });
  // The failed first try leaves 10 seconds before the retry: they are removed in that gap.
  await removeMember(leaver, owner.orgId);
  await instance!.waitForStatus("complete");
  expect(await run(taskId)).toMatchObject({ status: "refused", report: null });
  expect(await savedReports(taskId)).toHaveLength(0);
});
