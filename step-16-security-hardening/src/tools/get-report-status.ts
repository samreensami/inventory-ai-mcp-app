import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/tenant";
import { engineStatus } from "../reports/runner";
import { ENDED, RUN_STATUSES, type RunRow, findRun, latestRuns } from "../reports/store";
import { requireTenant } from "../tenant/context";
import { readFailure, toolError } from "./errors";
import { DATA_NOTICE, asData, dataNotice } from "./text";

// Step 13: where a sales report run is: its status, the step it is on, why it
// stopped (with what to do next), and a short summary once the report exists.
// Runs are the company's: any member may follow them, and admins need to see
// them to approve. Another company's run is "not found", like a missing one.

const LATEST = 5;

const inputSchema = z.strictObject({
  run_id: z.uuid().optional().describe("The run_id start_sales_report returned. Leave it out to list the company's latest reports."),
});

const reportSchema = z.object({
  orders: z.number().int(),
  revenue: z.number(),
  by_month: z.array(z.object({ month: z.string(), orders: z.number().int(), revenue: z.number() })),
  top_products: z.array(z.object({ product: z.string(), quantity: z.number().int(), revenue: z.number() })),
  top_customers: z.array(z.object({ customer: z.string(), orders: z.number().int(), revenue: z.number() })),
});

const runSchema = z.object({
  run_id: z.string(),
  status: z.enum(RUN_STATUSES),
  current_step: z.string(),
  error: z.string().nullable(),
  next_action: z.string(),
  started_by_you: z.boolean(),
  period_from: z.string(),
  period_to_exclusive: z.string(),
  started_at: z.string(),
  published_at: z.string().nullable(),
});

const outputSchema = z.object({
  run: runSchema.extend({ report: reportSchema.nullable() }).optional(),
  runs: z.array(runSchema).optional(),
  data_notice: dataNotice,
});

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** What the model (and the user) should do next, for each status. */
function nextAction(row: RunRow, isAdmin: boolean): string {
  switch (row.status) {
    case "running":
      return `Still building (${row.current_step}). Wait a few seconds, then call get_report_status again.`;
    case "awaiting_approval":
      return isAdmin
        ? "The report is ready and waiting for approval. Show the user the summary; if they want it published, call approve_report with this run_id."
        : "The report is ready and waiting for approval. Only a company admin can approve it: ask an admin of your company to approve it.";
    case "published":
      return "Done: the report is published. Nothing more to do.";
    case "refused":
      return "It was not published. If the reason is fixed (for example the right person is an admin again), start a new report with start_sales_report.";
    case "expired":
      return "Start a new report with start_sales_report, and ask an admin to approve it within 7 days.";
    case "failed":
      return "Start a new report with start_sales_report. If it fails again, ask an admin to check the server's logs.";
  }
}

/** The database's view, corrected by the engine's if the run died without recording why. */
async function withEngineCheck(row: RunRow): Promise<RunRow> {
  if (ENDED.includes(row.status)) return row;
  const engine = await engineStatus(row.run_id);
  if (engine !== "errored" && engine !== "terminated") return row;
  return { ...row, status: "failed", error: "The report job stopped unexpectedly before it finished." };
}

function toRun(row: RunRow, userId: string, isAdmin: boolean) {
  return {
    run_id: row.run_id,
    status: row.status,
    current_step: row.current_step,
    error: row.error,
    next_action: nextAction(row, isAdmin),
    started_by_you: row.started_by === userId,
    period_from: row.period_from,
    period_to_exclusive: row.period_to,
    started_at: row.started_at,
    published_at: row.published_at,
  };
}

function toReport(row: RunRow) {
  if (row.report_orders === null || row.report_revenue === null) return null;
  return {
    orders: row.report_orders,
    revenue: row.report_revenue,
    by_month: row.by_month ?? [],
    top_products: row.top_products ?? [],
    top_customers: row.top_customers ?? [],
  };
}

function summary(report: NonNullable<ReturnType<typeof toReport>>): string {
  const best = [...report.by_month].sort((a, b) => b.revenue - a.revenue)[0];
  const parts = [`${report.orders} orders, revenue ${money(report.revenue)}.`];
  if (best) parts.push(`Best month: ${best.month} (${money(best.revenue)}).`);
  const names: string[] = [];
  if (report.top_products[0]) names.push(`Top product: ${report.top_products[0].product} (${money(report.top_products[0].revenue)}).`);
  if (report.top_customers[0]) names.push(`Top customer: ${report.top_customers[0].customer} (${money(report.top_customers[0].revenue)}).`);
  return parts.join(" ") + (names.length ? `\n${asData(names)}` : "");
}

export function registerGetReportStatus(server: McpServer): void {
  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Report where a sales report started with start_sales_report is: its status (running, awaiting_approval, published, " +
        "refused, expired or failed), the step it is on, why it stopped if it did, what to do next, and once the report is " +
        "built a short summary (orders, revenue, totals by month, top products and customers). Without run_id, lists the " +
        "company's latest reports. While status is running, wait a few seconds and call again.",
      inputSchema,
      outputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ run_id }, ctx) => {
      const tenant = requireTenant(ctx);
      const isAdmin = tenant.role === "admin";
      try {
        if (!run_id) {
          const rows = await Promise.all((await forTenant(tenant, (db) => latestRuns(db, LATEST))).map(withEngineCheck));
          const runs = rows.map((r) => toRun(r, tenant.userId, isAdmin));
          const lines = runs.map((r) => `- ${r.run_id}: ${r.status} (${r.period_from} to ${r.period_to_exclusive})`);
          return {
            content: [{ type: "text", text: runs.length ? `Your company's latest reports:\n${lines.join("\n")}` : "Your company hasn't started any reports." }],
            structuredContent: { runs },
          };
        }

        const found = await forTenant(tenant, (db) => findRun(db, run_id));
        // The same answer for a run that doesn't exist and one that is another company's.
        if (!found) return toolError(`No report ${run_id} was found in your company. Call get_report_status without run_id to list them.`);
        const row = await withEngineCheck(found);
        const run = toRun(row, tenant.userId, isAdmin);
        const report = toReport(row);

        const parts = [`Report ${run.run_id}: ${run.status}${run.status === "running" ? ` (${run.current_step})` : ""}.`];
        if (run.error) parts.push(`Reason: ${run.error}`);
        if (report) parts.push(summary(report));
        parts.push(`Next: ${run.next_action}`);
        return { content: [{ type: "text", text: parts.join("\n") }], structuredContent: { run: { ...run, report }, data_notice: DATA_NOTICE } };
      } catch (error) {
        return readFailure(error, "check the report");
      }
    },
  );
}
