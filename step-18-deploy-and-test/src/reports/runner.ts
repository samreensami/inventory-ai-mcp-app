import { env } from "cloudflare:workers";
import { currentTrace, inSpan } from "../trace";
import { APPROVAL_EVENT, type ApprovalPayload, CONFIRM_EVENT, type ConfirmationPayload, type ReportParams } from "./message";

// Step 13: the only code that touches the SALES_REPORT Workflow binding.
// Tools call these after they have checked, in the company's own database,
// that the run belongs to the caller's company: instance IDs are global, so
// the database row is what keeps one company away from another's runs.

/** Starts a run. The instance ID is the run ID, so get_report_status and approve_report can find it. */
export async function startRun(params: ReportParams): Promise<void> {
  const { orgId, requestId } = params.envelope;
  await inSpan("workflow.start", { "report.id": params.runId, "org.id": orgId, "request.id": requestId }, async () => {
    // Step 17: the run says which trace started it, so its steps can point back here.
    const trace = currentTrace();
    await env.SALES_REPORT.create({ id: params.runId, params: trace ? { ...params, trace } : params });
  });
}

/** Sends the approval event to a run that is waiting for it. */
export async function sendApproval(runId: string, payload: ApprovalPayload): Promise<void> {
  await sendEvent(runId, APPROVAL_EVENT, payload);
}

/** Step 14: sends the user's answer to "confirm this long period?" to a run waiting for it. */
export async function sendConfirmation(runId: string, payload: ConfirmationPayload): Promise<void> {
  await sendEvent(runId, CONFIRM_EVENT, payload);
}

/** The span names the event, never what it says. */
function sendEvent(runId: string, type: string, payload: ApprovalPayload | ConfirmationPayload): Promise<void> {
  return inSpan("workflow.send_event", { "report.id": runId, "workflow.event": type, "request.id": payload.requestId }, async () => {
    const instance = await env.SALES_REPORT.get(runId);
    await instance.sendEvent({ type, payload });
  });
}

/**
 * Step 14: stops a run for good (tasks/cancel). A run that has already
 * finished can't be terminated, and that is fine: there is nothing to stop.
 */
export async function terminateRun(runId: string): Promise<void> {
  await inSpan("workflow.terminate", { "report.id": runId }, async () => {
    const instance = await env.SALES_REPORT.get(runId);
    try {
      await instance.terminate();
    } catch (error) {
      const status = (await instance.status()).status;
      if (status !== "complete" && status !== "errored" && status !== "terminated") throw error;
    }
  });
}

/**
 * The engine's own view of a run, or null if it can't be read. Used only to
 * notice a run that died without recording why (the database row says
 * "running" but the engine says it errored or was terminated).
 */
export async function engineStatus(runId: string): Promise<string | null> {
  try {
    const instance = await env.SALES_REPORT.get(runId);
    return (await instance.status()).status;
  } catch {
    return null;
  }
}
