import { type McpServer, ProtocolError, ProtocolErrorCode, type ServerContext, inputResponse } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type ErrorType, noteOutcome } from "../audit/call";
import { RecoverableError, forTenant } from "../db/tenant";
import { logLine } from "../log";
import { cancelRun, findRun, type RunRow } from "../reports/store";
import { sendConfirmation, terminateRun } from "../reports/runner";
import { CONFIRM_KEY, TASKS_EXTENSION, toTask, withEngineCheck } from "../reports/task";
import { type TenantContext, hasScope, requireTenant } from "../tenant/context";

// Step 14: the Tasks extension's methods, for report runs started by
// generate_sales_report. Every call is authenticated (the tenant comes from
// the verified token, membership re-checked on this request) and every task
// is checked against the caller's company AND user: a task is its starter's.
// Another company's task, another user's task, a malformed ID and a missing
// one all get the same answer, so a guessed ID reveals nothing.

/** The spec's error for an unknown task (-32602), used for every "not yours" too. */
function notFound(): ProtocolError {
  return new ProtocolError(ProtocolErrorCode.InvalidParams, "Failed to retrieve task: Task not found");
}

/**
 * Step 16: answering or cancelling a task changes a report, so it needs the
 * same scope as starting one. Tasks aren't tools, so the SDK's per-tool check
 * (src/auth/tool-scopes.ts) never sees them and this is a JSON-RPC error.
 */
function requireWriteScope(tenant: TenantContext, ctx: ServerContext): void {
  if (hasScope(tenant, "sales:write")) return;
  noteOutcome(ctx, "refused");
  throw new ProtocolError(
    ProtocolErrorCode.InvalidRequest,
    'Forbidden (403): this connection was not granted the "sales:write" scope, so it can\'t change a report task.',
  );
}

const taskIdParams = z.object({ taskId: z.string().min(1).max(100) });


/** The caller's own run, or the "not found" error. */
async function ownRun(tenant: TenantContext, taskId: string, ctx: ServerContext): Promise<RunRow> {
  if (!z.uuid().safeParse(taskId).success) throw notFound();
  let row: RunRow | null;
  try {
    row = await forTenant(tenant, (db) => findRun(db, taskId));
  } catch (error) {
    if (error instanceof RecoverableError) throw notFound();
    noteOutcome(ctx, "error", "database");
    throw new ProtocolError(ProtocolErrorCode.InternalError, "The sales database did not respond. Try again in a moment.");
  }
  // findRun already hides other companies' runs; this hides other users' runs.
  if (!row || row.started_by !== tenant.userId) throw notFound();
  return withEngineCheck(row);
}

/** Step 17: the call was noted as "ok" and then something broke: correct the note, say why, and let the error go on. */
function failed(ctx: ServerContext, part: ErrorType): (error: unknown) => never {
  return (error) => {
    const { orgId, userId, requestId } = requireTenant(ctx);
    noteOutcome(ctx, "error", part);
    logLine("error", "task_call_failed", { orgId, userId, requestId, part }, error);
    throw error;
  };
}

export function registerReportTasks(server: McpServer): void {
  const low = server.server;
  low.registerCapabilities({ extensions: { [TASKS_EXTENSION]: {} } });

  low.setRequestHandler("tasks/get", { params: taskIdParams }, async ({ taskId }, ctx) => {
    const tenant = requireTenant(ctx);
    return { ...toTask(await ownRun(tenant, taskId, ctx)) };
  });

  // The SDK lifts params.inputResponses (the multi-round-trip field) into
  // ctx.mcpReq.inputResponses before the handler runs.
  low.setRequestHandler("tasks/update", { params: taskIdParams }, async ({ taskId }, ctx) => {
    const tenant = requireTenant(ctx);
    requireWriteScope(tenant, ctx);
    const row = await ownRun(tenant, taskId, ctx);
    noteOutcome(ctx, "ok");
    // Answers to questions that aren't outstanding are ignored (the spec's rule).
    if (toTask(row).status !== "input_required") return {};
    const answer = inputResponse(ctx.mcpReq.inputResponses, CONFIRM_KEY);
    if (answer.kind !== "elicit") return {};
    // Untrusted input: only a literal true counts as yes.
    const accepted = answer.action === "accept" && answer.content?.confirm === true;
    // Who answered comes from this request's verified tenant, never from the answer.
    // The Workflow re-checks that it is the starter and that they are still a member.
    await sendConfirmation(row.run_id, { userId: tenant.userId, requestId: tenant.requestId, accepted }).catch(failed(ctx, "workflow"));
    return {};
  });

  low.setRequestHandler("tasks/cancel", { params: taskIdParams }, async ({ taskId }, ctx) => {
    const tenant = requireTenant(ctx);
    requireWriteScope(tenant, ctx);
    const row = await ownRun(tenant, taskId, ctx);
    noteOutcome(ctx, "ok");
    const status = toTask(row).status;
    // A finished task stays as it is.
    if (status !== "working" && status !== "input_required") return {};
    // Record why first, so tasks/get says "cancelled" even before the engine stops.
    await forTenant(tenant, (db) => cancelRun(db, row.run_id, "Cancelled by the person who started the report.")).catch(failed(ctx, "database"));
    await terminateRun(row.run_id).catch(failed(ctx, "workflow"));
    return {};
  });
}
