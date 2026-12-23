import { introspectWorkflow } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../src/db/tenant";
import { findRun, readOrdersPage, recordRun, saveReport } from "../src/reports/store";
import { reportPeriod } from "../src/tools/start-sales-report";
import { type TestUser, addMember, callTool, createUser, postMcp, removeMember, tokenFor, callConfirmed } from "./helpers";
import { ownerSql } from "./owner-db";
import { seedFixture } from "./sales-fixture";

// Step 13: the generate_sales_report Workflow and its three tools.
//
// The Workflow really runs, in the local Workflows engine. introspectWorkflow
// lets a test reach the instance a tool created (to wait for a step, or to make
// a step fail once). The numbers are the sales fixture's, worked out by hand:
// 4 orders, 1010 in all; Jan 200, Mar 350, Apr 460; Rice 5kg 660, Tea 1kg 350;
// Alpha Traders 710, Gamma Mart 200, Beta Stores 100.

type RunOut = {
  run_id: string;
  status: string;
  current_step: string;
  error: string | null;
  next_action: string;
  published_at: string | null;
  report: {
    orders: number;
    revenue: number;
    by_month: { month: string; revenue: number }[];
    top_products: { product: string; revenue: number }[];
    top_customers: { customer: string; revenue: number }[];
  } | null;
};

async function setRole(user: TestUser, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind(role, user.userId, orgId).run();
}

async function start(token: string): Promise<string> {
  const body = await callTool(token, "start_sales_report", { year: 2026 });
  expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
  return (body.result?.structuredContent as { run_id: string }).run_id;
}

async function status(token: string, runId: string): Promise<RunOut> {
  const body = await callTool(token, "get_report_status", { run_id: runId });
  expect(body.result?.isError, body.result?.content?.[0]?.text).toBeFalsy();
  return (body.result?.structuredContent as { run: RunOut }).run;
}

async function publishedBy(orgId: string, runId: string): Promise<string | null | undefined> {
  const [row] = await ownerSql<{ published_by: string | null }>(`SELECT published_by FROM reports WHERE org_id = $1 AND run_id = $2`, [orgId, runId]);
  return row?.published_by;
}

let owner: TestUser; // admin (created the company)
let approver: TestUser; // a second admin
let member: TestUser; // a plain member, who starts the reports
let outsider: TestUser; // an admin of ANOTHER company
let ownerToken: string;
let memberToken: string;

beforeAll(async () => {
  owner = await createUser("Report company");
  await seedFixture(owner.orgId);
  approver = await createUser("Report approver");
  member = await createUser("Report member");
  outsider = await createUser("Report outsider");
  await addMember(approver, owner.orgId, "admin");
  await addMember(member, owner.orgId, "member");
  ownerToken = await tokenFor(owner);
  memberToken = await tokenFor(member, { orgId: owner.orgId });
});

describe("the report tools", () => {
  it("have the right annotations", async () => {
    const body = (await (await postMcp(ownerToken, "tools/list")).json()) as { result: { tools: { name: string; annotations: unknown }[] } };
    const find = (name: string) => body.result.tools.find((t) => t.name === name)?.annotations;
    expect(find("start_sales_report")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(find("get_report_status")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(find("approve_report")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("works out the period: a calendar year, or the 12 months up to this month", () => {
    expect(reportPeriod(2026)).toEqual({ from: "2026-01-01", to: "2027-01-01" });
    expect(reportPeriod(undefined, new Date("2026-12-20T00:00:00Z"))).toEqual({ from: "2026-01-01", to: "2027-01-01" });
    expect(reportPeriod(undefined, new Date("2026-03-05T00:00:00Z"))).toEqual({ from: "2025-04-01", to: "2026-04-01" });
  });
});

describe("a report run, start to publish", () => {
  it("builds the report, waits for an admin, refuses others, then publishes", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    const runId = await start(memberToken);
    const [instance] = await workflow.get();

    // compute totals returns a small reference, not the rows.
    expect(await instance!.waitForStepResult({ name: "compute totals" })).toEqual({ orders: 4, revenue: 1010 });
    const ready = await status(memberToken, runId);
    expect(ready.status).toBe("awaiting_approval");
    expect(ready.next_action).toContain("admin");
    expect(ready.report).toMatchObject({ orders: 4, revenue: 1010 });
    expect(ready.report?.by_month).toEqual([
      { month: "2026-01", orders: 1, revenue: 200 },
      { month: "2026-03", orders: 2, revenue: 350 },
      { month: "2026-04", orders: 1, revenue: 460 },
    ]);
    expect(ready.report?.top_products.map((p) => [p.product, p.revenue])).toEqual([["Rice 5kg", 660], ["Tea 1kg", 350]]);
    expect(ready.report?.top_customers.map((c) => [c.customer, c.revenue])).toEqual([["Alpha Traders", 710], ["Gamma Mart", 200], ["Beta Stores", 100]]);

    // A member can't approve.
    const asMember = await callConfirmed(memberToken, "approve_report", { run_id: runId });
    expect(asMember.result?.content?.[0]?.text).toContain("Forbidden (403)");

    // Another company's admin can neither see nor approve it: the same "not found" as a missing run.
    const outsiderToken = await tokenFor(outsider);
    for (const tool of ["get_report_status", "approve_report"]) {
      const body = await callTool(outsiderToken, tool, { run_id: runId });
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0]?.text).toContain("No report");
      expect(JSON.stringify(body)).not.toContain("1010");
    }

    const approved = await callConfirmed(ownerToken, "approve_report", { run_id: runId });
    expect(approved.result?.isError, approved.result?.content?.[0]?.text).toBeFalsy();
    await instance!.waitForStatus("complete");
    const done = await status(memberToken, runId);
    expect(done.status).toBe("published");
    expect(done.published_at).not.toBeNull();
    expect(await publishedBy(owner.orgId, runId)).toBe(owner.userId);

    // One page row and one report: nothing counted twice.
    const [counts] = await ownerSql<{ parts: number; reports: number }>(
      `SELECT (SELECT count(*)::int FROM report_parts WHERE run_id = $1) AS parts, (SELECT count(*)::int FROM reports WHERE run_id = $1) AS reports`,
      [runId],
    );
    expect(counts).toEqual({ parts: 1, reports: 1 });
  });

  it("a page step that fails once is retried, and the totals are still right", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    await workflow.modifyAll(async (m) => {
      await m.disableRetryDelays();
      await m.mockStepError({ name: "read orders page 1" }, new Error("The sales database did not respond."), 1);
    });
    await start(memberToken);
    const [instance] = await workflow.get();
    expect(await instance!.waitForStepResult({ name: "compute totals" })).toEqual({ orders: 4, revenue: 1010 });
  });

  it("expires with a clear reason when no admin approves in time", { timeout: 60_000 }, async () => {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    await workflow.modifyAll(async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    const runId = await start(memberToken);
    const [instance] = await workflow.get();
    await instance!.waitForStatus("complete");
    const run = await status(memberToken, runId);
    expect(run.status).toBe("expired");
    expect(run.error).toContain("No admin approved");
    expect(run.next_action).toContain("start_sales_report");
    expect(await publishedBy(owner.orgId, runId)).toBeNull();
  });
});

describe("authority at run time: rights are re-checked right before publishing", () => {
  // The publish step's first try fails (as if the database blinked), so its
  // real work runs only after the 10-second retry delay. The test changes
  // someone's rights in that gap: AFTER the approval was accepted, BEFORE publishing.
  async function approveThenChange(change: () => Promise<void>) {
    await using workflow = await introspectWorkflow(env.SALES_REPORT);
    await workflow.modifyAll(async (m) => {
      await m.mockStepError({ name: "publish" }, new Error("The sales database did not respond."), 1);
    });
    const runId = await start(memberToken);
    const [instance] = await workflow.get();
    await instance!.waitForStepResult({ name: "compute totals" });

    const approved = await callConfirmed(await tokenFor(approver, { orgId: owner.orgId }), "approve_report", { run_id: runId });
    expect(approved.result?.isError, approved.result?.content?.[0]?.text).toBeFalsy();
    await change();

    await instance!.waitForStatus("complete");
    return { runId, run: await status(ownerToken, runId) };
  }

  it("an approver demoted between approval and publish: the report is NOT published", { timeout: 90_000 }, async () => {
    const { runId, run } = await approveThenChange(() => setRole(approver, owner.orgId, "member"));
    try {
      expect(run.status).toBe("refused");
      expect(run.error).toContain("The approver");
      expect(run.error).toContain("admin");
      expect(await publishedBy(owner.orgId, runId)).toBeNull();
      expect(run.published_at).toBeNull();
    } finally {
      await setRole(approver, owner.orgId, "admin");
    }
  });

  it("a starter removed between approval and publish: the report is NOT published", { timeout: 90_000 }, async () => {
    const { runId, run } = await approveThenChange(() => removeMember(member, owner.orgId));
    try {
      expect(run.status).toBe("refused");
      expect(run.error).toContain("The person who started the report");
      expect(await publishedBy(owner.orgId, runId)).toBeNull();
    } finally {
      await addMember(member, owner.orgId, "member");
    }
  });
});

describe("the store's steps are safe to run twice", () => {
  it("a page read twice and a report computed twice leave one page row, one report and the same totals", async () => {
    const company = await createUser("Report idempotency");
    await seedFixture(company.orgId);
    const runId = crypto.randomUUID();
    const scope = { orgId: company.orgId, databaseBinding: company.databaseBinding };
    await forTenant(scope, (db) => recordRun(db, { runId, startedBy: company.userId, from: "2026-01-01", to: "2027-01-01" }));
    for (let i = 0; i < 2; i++) {
      const ref = await forTenant(scope, (db) => readOrdersPage(db, { runId, page: 1, after: null, stepName: "read orders page 1" }));
      expect(ref).toEqual({ page: 1, orders: 4, next: null });
    }
    const first = await forTenant(scope, (db) => saveReport(db, runId));
    const second = await forTenant(scope, (db) => saveReport(db, runId));
    expect(first).toEqual({ orders: 4, revenue: 1010 });
    expect(second).toEqual(first);
    const [counts] = await ownerSql<{ parts: number; reports: number }>(
      `SELECT (SELECT count(*)::int FROM report_parts WHERE run_id = $1) AS parts, (SELECT count(*)::int FROM reports WHERE run_id = $1) AS reports`,
      [runId],
    );
    expect(counts).toEqual({ parts: 1, reports: 1 });

    // Another company's transaction can't see the run at all.
    const other = await createUser("Report other company");
    expect(await forTenant({ orgId: other.orgId, databaseBinding: other.databaseBinding }, (db) => findRun(db, runId))).toBeNull();
  });
});
