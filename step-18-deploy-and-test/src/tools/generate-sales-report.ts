import { logLine } from "../log";
import { CLIENT_CAPABILITIES_META_KEY, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { needsScope } from "../auth/tool-scopes";
import { forTenant } from "../db/tenant";
import { startRun } from "../reports/runner";
import { endRun, findRun, recordRun } from "../reports/store";
import { POLL_INTERVAL_MS, TASKS_EXTENSION, needsConfirmation, periodDays, toTask } from "../reports/task";
import { checkWriteLimit } from "../state/client";
import { hasScope, requireTenant } from "../tenant/context";
import { envelopeFor } from "../tenant/names";
import { TASK_STATUS } from "../widgets/resources";
import { reportPeriod } from "./start-sales-report";
import { missingScope, outage, toolError } from "./errors";

// Step 14: generate_sales_report, the task-based way to build a report.
//
// With a client that declares the Tasks extension on this request, it starts
// the step 13 Workflow and answers at once with a task handle: the task ID is
// the Workflow instance ID. The client follows it with tasks/get, answers a
// confirmation with tasks/update, and stops it with tasks/cancel
// (src/tools/report-tasks.ts). Without Tasks it starts the same run and
// answers like start_sales_report, so get_report_status still follows it.

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_MONTHS = 36;

const inputSchema = z.strictObject({
  from_month: z.string().regex(MONTH).optional().describe("First month of the report, YYYY-MM. Leave both months out for the last 12 months."),
  to_month: z.string().regex(MONTH).optional().describe("Last month of the report (included), YYYY-MM. At most 36 months after from_month."),
  confirm_long_period: z
    .boolean()
    .optional()
    .describe(
      "Only for clients without task support: set it to true ONLY after the user has said yes to a report over more than a year. " +
        "Never set it on your own.",
    ),
});

/** [from, to) for the months given, or the last 12 months. */
export function monthsPeriod(fromMonth?: string, toMonth?: string, today = new Date()): { from: string; to: string } | string {
  if (!fromMonth && !toMonth) return reportPeriod(undefined, today);
  if (!fromMonth || !toMonth) return "Give both from_month and to_month, or neither for the last 12 months.";
  const [fy, fm] = fromMonth.split("-").map(Number) as [number, number];
  const [ty, tm] = toMonth.split("-").map(Number) as [number, number];
  const months = (ty - fy) * 12 + (tm - fm) + 1;
  if (months < 1) return "to_month must be the same as or after from_month.";
  if (months > MAX_MONTHS) return `A report can cover at most ${MAX_MONTHS} months.`;
  const end = new Date(Date.UTC(ty, tm, 1)).toISOString().slice(0, 10);
  return { from: `${fromMonth}-01`, to: end };
}

/** True when the client declared the Tasks extension on THIS request. */
function clientSupportsTasks(ctx: ServerContext): boolean {
  const declared = (ctx.mcpReq as { envelope?: Record<string, unknown> }).envelope?.[CLIENT_CAPABILITIES_META_KEY] as
    | { extensions?: Record<string, unknown> }
    | undefined;
  return declared?.extensions?.[TASKS_EXTENSION] !== undefined;
}

export function registerGenerateSalesReport(server: McpServer): void {
  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report",
      scopeChallenge: needsScope("sales:write"),
      description:
        "Build a sales report for the signed-in user's company in the background: totals by month, the top products and the " +
        "top customers for a range of months (up to 36), or the last 12 months if no months are given. Clients with task " +
        "support get a task to follow; a period over a year asks the user to confirm first. Other clients get a run_id: " +
        "follow it with get_report_status. A company admin publishes the finished report with approve_report. Each call " +
        "starts a new report.",
      inputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: TASK_STATUS.uri } },
    },
    async ({ from_month, to_month, confirm_long_period }, ctx) => {
      const tenant = requireTenant(ctx);
      const period = monthsPeriod(from_month, to_month);
      if (typeof period === "string") return toolError(period);
      const { from, to } = period;
      const asTask = clientSupportsTasks(ctx);
      const long = needsConfirmation(from, to);

      // Without Tasks there is no input_required: the plain two-call fallback.
      if (long && !asTask && confirm_long_period !== true) {
        return {
          content: [
            {
              type: "text",
              text:
                `This report would cover ${periodDays(from, to)} days (${from} to ${to}, end not included), more than a year, so ` +
                "it takes longer. Ask the user to confirm. If they say yes, call generate_sales_report again with the same " +
                "months and confirm_long_period: true. Nothing was started.",
            },
          ],
        };
      }

      const limited = await checkWriteLimit(tenant);
      if (limited) return limited;
      if (!hasScope(tenant, "sales:write")) return missingScope("sales:write", "start a report");

      const runId = crypto.randomUUID();
      try {
        await forTenant(tenant, (db) => recordRun(db, { runId, startedBy: tenant.userId, from, to }));
      } catch {
        return outage("database", "No report was started: the sales database did not respond. Try the same call again in a moment.");
      }
      try {
        // With Tasks, a long period waits in the Workflow for the user's answer.
        await startRun({ v: 1, envelope: { ...envelopeFor(tenant) }, runId, needsConfirmation: asTask && long });
      } catch (error) {
        logLine("error", "report_start_failed", { orgId: tenant.orgId, requestId: tenant.requestId, runId }, error);
        await forTenant(tenant, (db) => endRun(db, runId, "failed", "The report job could not be started.")).catch(() => {});
        return outage("workflow", "No report was started: the report job could not be started. Try the same call again in a moment.");
      }

      if (asTask) {
        // The run's row exists, so tasks/get already works for this ID.
        const row = await forTenant(tenant, (db) => findRun(db, runId)).catch(() => null);
        const now = new Date().toISOString();
        const task = row
          ? toTask(row)
          : { taskId: runId, status: "working" as const, createdAt: now, lastUpdatedAt: now, ttlMs: null, pollIntervalMs: POLL_INTERVAL_MS };
        return {
          resultType: "task",
          taskId: task.taskId,
          status: task.status,
          statusMessage: "The report has started.",
          createdAt: task.createdAt,
          lastUpdatedAt: task.lastUpdatedAt,
          ttlMs: task.ttlMs,
          pollIntervalMs: task.pollIntervalMs,
          // The SDK types a tool's return as a CallToolResult, but the Tasks
          // extension's CreateTaskResult (resultType "task") is a different
          // result family that the SDK passes through on tools/call. The cast
          // is the only way to say so; the test checks the wire shape.
        } as unknown as { content: [] };
      }

      return {
        content: [
          {
            type: "text",
            text:
              `Report ${runId} started for ${from} to ${to} (end not included). It runs in the background; call ` +
              "get_report_status with this run_id to follow it. When it is ready, a company admin approves it with approve_report.",
          },
        ],
        structuredContent: { run_id: runId, status: "running", period_from: from, period_to_exclusive: to },
      };
    },
  );
}
