import { logLine } from "../log";
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig, type WorkflowStepContext } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { DatabaseUnavailableError, RecoverableError, type TenantDb, type TenantScope, forTenant } from "../db/tenant";
import { recheckEnvelope } from "../tenant/envelope";
import { NO_PLACEMENT, runAsService } from "../tenant/service";
import { inSpan } from "../trace";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  AWAITING_CONFIRMATION,
  CONFIRM_EVENT,
  CONFIRM_TIMEOUT,
  MAY_APPROVE,
  MAY_START,
  type ReportParams,
  approvalPayloadSchema,
  confirmationPayloadSchema,
  reportParamsSchema,
} from "./message";
import { type PageCursor, type PageRef, publishReport, readOrdersPage, saveReport, setStep } from "./store";

// Step 13: the generate_sales_report Workflow. One durable job, in fixed,
// named steps:
//
//   ask for confirmation         step 14, periods over a year only: the run shows
//   wait for confirmation        "waiting for your confirmation" (tasks/get:
//   check confirmation           input_required), waits for tasks/update's answer,
//                                then re-checks who answered and that they are
//                                still a member, or cancels with the reason
//   read orders page 1, 2, ...   one page of the year's orders each; saves the
//                                page's totals in report_parts, returns only
//                                { page, orders, next cursor }
//   compute totals               adds the pages up into the run's report
//                                (upsert on run ID); run -> awaiting approval
//   wait for approval            step.waitForEvent, up to 7 days
//   publish                      re-checks the approver (still an admin) and
//                                the starter (still a member), then publishes,
//                                or ends the run as refused with the reason
//
// Each step's result is saved by the engine, so after a crash or a retry the
// run resumes after the last finished step and never repeats it. A step that
// fails is retried (STEP_CONFIG); every step is safe to run twice (store.ts).
//
// Like the queue consumer, this is where a tenant is resolved: from the
// envelope in the params, re-checked at the start of every step.

/** Retries for steps that touch the databases: a sleeping Neon branch gets time to wake. */
const STEP_CONFIG: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};

/** 1,000 pages of 500 orders: far more than a year of any customer we serve. A guard against a loop that never ends. */
const MAX_PAGES = 1000;

type Refused = { refused: string };
const isRefused = (value: unknown): value is Refused => typeof value === "object" && value !== null && "refused" in value;

function log(params: ReportParams, status: string, recorded = true): void {
  // The company, run and request only: never report numbers or rows.
  // recorded: false means the run ended but its company has no database to write that in.
  logLine("info", "report_run", { orgId: params.envelope.orgId, requestId: params.envelope.requestId, runId: params.runId, status, recorded });
}

/** Step 17: a step's work in its own span, pointing back at the call that started the report. A retried step gets a new span, with its attempt number. */
function traced<T>(params: ReportParams, name: string, work: () => Promise<T>): (ctx: Pick<WorkflowStepContext, "attempt">) => Promise<T> {
  return (ctx) =>
    inSpan(
      "workflow.step",
      { "step.name": name, "step.attempt": ctx.attempt, "report.id": params.runId, "org.id": params.envelope.orgId, "request.id": params.envelope.requestId },
      (span) => {
        span.link(params.trace);
        return work();
      },
    );
}

/**
 * The company's database scope, from the envelope, with the user's CURRENT
 * rights checked. Refused (removed or demoted) comes back as a value, so the
 * run can end with the reason; a database that didn't answer throws, so the
 * engine retries the step.
 */
async function tenantFor(envelope: ReportParams["envelope"], roles: readonly ("admin" | "member")[], who: string): Promise<TenantScope | Refused> {
  const check = await recheckEnvelope(envelope, roles);
  if (check.ok) return check.tenant;
  if (check.reason === "database unavailable") throw new Error(check.detail);
  if (check.reason === "membership revoked" || check.reason === "role no longer allowed") return { refused: `${who}: ${check.detail}` };
  throw new NonRetryableError(`The report can't run: ${check.detail}`);
}

// Recording why a run ended is nobody's action: the person may just have been
// removed. The "report-recorder" service does it, and it can't publish.

/** Ends the run with a reason, in the company's own database. Safe to run twice. */
async function recordEnd(params: ReportParams, status: "refused" | "expired" | "failed", reason: string): Promise<void> {
  const done = await runAsService("report-recorder", "endRun", params.envelope, params.runId, status, reason);
  if (done === NO_PLACEMENT) log(params, status, false);
}

/** Step 14: cancels the run with a reason, in the company's own database. Safe to run twice. */
async function recordCancel(params: ReportParams, reason: string): Promise<void> {
  const done = await runAsService("report-recorder", "cancelRun", params.envelope, params.runId, reason);
  if (done === NO_PLACEMENT) log(params, "cancelled", false);
}

/** Runs store code, turning "no such run" into an error the engine won't retry. */
async function inCompany<T>(scope: TenantScope, work: (db: TenantDb) => Promise<T>): Promise<T> {
  try {
    return await forTenant(scope, work);
  } catch (error) {
    if (error instanceof RecoverableError) throw new NonRetryableError(error.message);
    if (error instanceof DatabaseUnavailableError) throw new Error("The sales database did not respond.");
    throw error;
  }
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, ReportParams> {
  async run(event: Readonly<WorkflowEvent<ReportParams>>, step: WorkflowStep): Promise<{ status: string; reason?: string }> {
    const parsed = reportParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("The report run's params aren't { v, envelope, runId }.");
    const params = parsed.data;
    const { runId } = params;

    const refuse = async (reason: string) => {
      await step.do("record refusal", STEP_CONFIG, traced(params, "record refusal", () => recordEnd(params, "refused", reason)));
      log(params, "refused");
      return { status: "refused", reason };
    };

    const cancel = async (reason: string) => {
      await step.do("record cancellation", STEP_CONFIG, traced(params, "record cancellation", () => recordCancel(params, reason)));
      log(params, "cancelled");
      return { status: "cancelled", reason };
    };

    try {
      // 0. Step 14: a period over a year waits for the starter to confirm it.
      if (params.needsConfirmation) {
        const asked = await step.do("ask for confirmation", STEP_CONFIG, traced(params, "ask for confirmation", async () => {
          const tenant = await tenantFor(params.envelope, MAY_START, "The person who started the report");
          if (isRefused(tenant)) return tenant;
          await inCompany(tenant, (db) => setStep(db, runId, AWAITING_CONFIRMATION));
          return { asked: true as const };
        }));
        if (isRefused(asked)) return await cancel(asked.refused);

        let answer;
        try {
          answer = await step.waitForEvent("wait for confirmation", { type: CONFIRM_EVENT, timeout: CONFIRM_TIMEOUT });
        } catch {
          return await cancel(`No answer to the confirmation within ${CONFIRM_TIMEOUT}, so the report was cancelled. Start it again to try once more.`);
        }

        // Re-check the answer NOW: the same user who started it, still a member.
        const decision = await step.do("check confirmation", STEP_CONFIG, traced(params, "check confirmation", async () => {
          const payload = confirmationPayloadSchema.safeParse(answer.payload);
          if (!payload.success) return { refused: "The confirmation was malformed, so the report was cancelled." };
          if (payload.data.userId !== params.envelope.userId) {
            return { refused: "The confirmation did not come from the person who started the report, so the report was cancelled." };
          }
          const tenant = await tenantFor(params.envelope, MAY_START, "The person who started the report");
          if (isRefused(tenant)) return { refused: `${tenant.refused} The report was cancelled.` };
          if (!payload.data.accepted) return { refused: "You chose not to run a report over more than a year, so it was cancelled." };
          await inCompany(tenant, (db) => setStep(db, runId, "confirmed"));
          return { confirmed: true as const };
        }));
        if (isRefused(decision)) return await cancel(decision.refused);
      }

      // 1. Read the period's orders, one page per step. The cursor is all that
      // passes from one step to the next.
      let after: PageCursor | null = null;
      let page = 0;
      do {
        page += 1;
        if (page > MAX_PAGES) throw new NonRetryableError(`More than ${MAX_PAGES} pages of orders: the period is too large.`);
        const stepName = `read orders page ${page}`;
        const cursor: PageCursor | null = after;
        const pageNo = page;
        const ref: PageRef | Refused = await step.do(stepName, STEP_CONFIG, traced(params, stepName, async (): Promise<PageRef | Refused> => {
          const tenant = await tenantFor(params.envelope, MAY_START, "The person who started the report");
          if (isRefused(tenant)) return tenant;
          return inCompany(tenant, (db) => readOrdersPage(db, { runId, page: pageNo, after: cursor, stepName }));
        }));
        if (isRefused(ref)) return await refuse(ref.refused);
        after = ref.next;
      } while (after);

      // 2. Add the pages up into the report.
      const totals = await step.do("compute totals", STEP_CONFIG, traced(params, "compute totals", async () => {
        const tenant = await tenantFor(params.envelope, MAY_START, "The person who started the report");
        if (isRefused(tenant)) return tenant;
        return inCompany(tenant, (db) => saveReport(db, runId));
      }));
      if (isRefused(totals)) return await refuse(totals.refused);
      // null: the run had already ended (it can't, here, but don't publish a run that has).
      if (totals === null) return { status: "ended" };
      log(params, "awaiting_approval");

      // 3. Wait for an admin's approval. The instance sleeps, using no CPU,
      // until approve_report sends the event or the timeout passes.
      let approval;
      try {
        approval = await step.waitForEvent("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      } catch {
        const reason = `No admin approved the report within ${APPROVAL_TIMEOUT}. Start a new report to try again.`;
        await step.do("record expiry", STEP_CONFIG, traced(params, "record expiry", () => recordEnd(params, "expired", reason)));
        log(params, "expired");
        return { status: "expired", reason };
      }

      // 4. Publish, after re-checking BOTH people's rights now, not when they acted.
      const published = await step.do("publish", STEP_CONFIG, traced(params, "publish", async () => {
        const payload = approvalPayloadSchema.safeParse(approval.payload);
        if (!payload.success) return { refused: "The approval event was malformed." };
        const approverEnvelope = { orgId: params.envelope.orgId, userId: payload.data.approverId, requestId: payload.data.requestId };
        const approver = await tenantFor(approverEnvelope, MAY_APPROVE, "The approver");
        if (isRefused(approver)) return approver;
        const starter = await tenantFor(params.envelope, MAY_START, "The person who started the report");
        if (isRefused(starter)) return starter;
        const ok = await inCompany(starter, (db) => publishReport(db, runId, payload.data.approverId));
        return ok ? { published: true as const } : { refused: "The run had already ended, so the report was not published." };
      }));
      if (isRefused(published)) return await refuse(published.refused);
      log(params, "published");
      return { status: "published" };
    } catch (error) {
      // A step ran out of retries, or can never succeed: record a reason the
      // user can act on, then let the run end as errored.
      // Our own errors carry a message written for the user; anything else
      // (a bug) gets a plain one, and its details stay in the logs.
      const reason =
        error instanceof NonRetryableError || (error instanceof Error && error.message === "The sales database did not respond.")
          ? error.message
          : "A step of the report failed after several tries.";
      logLine("error", "report_run_failed", { orgId: params.envelope.orgId, requestId: params.envelope.requestId, runId }, error);
      await step.do("record failure", STEP_CONFIG, traced(params, "record failure", () =>
        recordEnd(params, "failed", `${reason.slice(0, 300)} Start a new report; if it fails again, ask an admin to check the server's logs.`),
      ));
      log(params, "failed");
      throw error;
    }
  }
}
