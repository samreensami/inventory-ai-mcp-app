// Step 14: a report run seen as an MCP task (the Tasks extension,
// io.modelcontextprotocol/tasks). The task ID IS the Workflow instance ID,
// which is also the run's key in report_runs, so any copy of the stateless
// Worker can answer for any task: the state lives in Neon and in the engine,
// never in memory.
//
//   run in report_runs                         task
//   running, "waiting for your confirmation"   input_required (+ inputRequests)
//   running, any other step                    working (statusMessage = progress)
//   awaiting_approval or published             completed (result = the saved report)
//   refused, step "cancelled"                  cancelled (statusMessage = why)
//   refused / expired / failed, no report      failed (error + statusMessage)
//
// A run whose report was saved stays "completed" even if the approval later
// expires: a task never leaves a terminal status.
import { AWAITING_CONFIRMATION, CANCELLED_STEP, CONFIRM_OVER_DAYS } from "./message";
import { engineStatus } from "./runner";
import { ENDED, type RunRow } from "./store";
import { DATA_NOTICE, asData } from "../tools/text";

export const TASKS_EXTENSION = "io.modelcontextprotocol/tasks";

/** The one input a report task can ask for. Keys are never reused for another question. */
export const CONFIRM_KEY = "confirm_long_period";

/** How often a client should poll tasks/get. */
export const POLL_INTERVAL_MS = 3000;

export type TaskStatus = "working" | "input_required" | "completed" | "failed" | "cancelled";

/** The spec's DetailedTask, as tasks/get returns it. */
export interface DetailedTask {
  taskId: string;
  status: TaskStatus;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs: number;
  inputRequests?: Record<string, { method: "elicitation/create"; params: Record<string, unknown> }>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const money = (n: number) => n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** Days in [from, to). */
export function periodDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

export function needsConfirmation(from: string, to: string): boolean {
  return periodDays(from, to) > CONFIRM_OVER_DAYS;
}

/** The elicitation form that asks the starter to confirm a long period. Text only: no data. */
export function confirmationRequest(row: Pick<RunRow, "period_from" | "period_to">) {
  const days = periodDays(row.period_from, row.period_to);
  return {
    method: "elicitation/create" as const,
    params: {
      mode: "form",
      message:
        `This report covers ${days} days (${row.period_from} to ${row.period_to}, end not included), more than a year. ` +
        "It reads every order in that period, so it takes longer. Run it?",
      requestedSchema: {
        type: "object",
        properties: {
          confirm: { type: "boolean", title: "Run the report for this whole period", default: false },
        },
        required: ["confirm"],
      },
    },
  };
}

/** What the run is doing now, for statusMessage. */
function progress(row: RunRow): string {
  if (row.current_step === AWAITING_CONFIRMATION) return "Waiting for you to confirm the period.";
  const read = row.orders_read > 0 ? ` ${row.orders_read} orders read so far.` : "";
  return `Building the report: ${row.current_step}.${read}`;
}

/** The report as the task's result: the same shape generate_sales_report would return. */
export function reportResult(row: RunRow) {
  const report = {
    orders: row.report_orders ?? 0,
    revenue: row.report_revenue ?? 0,
    by_month: row.by_month ?? [],
    top_products: row.top_products ?? [],
    top_customers: row.top_customers ?? [],
  };
  const publication =
    row.status === "published"
      ? "It is published."
      : "It is saved and waiting for a company admin to publish it with approve_report.";
  const best = [...report.by_month].sort((a, b) => b.revenue - a.revenue)[0];
  const text = [
    `Report ${row.run_id} (${row.period_from} to ${row.period_to}, end not included): ${report.orders} orders, revenue ${money(report.revenue)}.`,
    best ? `Best month: ${best.month} (${money(best.revenue)}).` : "",
    publication,
  ]
    .filter(Boolean)
    .join(" ");
  const names = [
    ...(report.top_products[0] ? [`Top product: ${report.top_products[0].product}`] : []),
    ...(report.top_customers[0] ? [`Top customer: ${report.top_customers[0].customer}`] : []),
  ];
  return {
    content: [{ type: "text", text: names.length ? `${text}\n${asData(names)}` : text }],
    structuredContent: {
      data_notice: DATA_NOTICE,
      run_id: row.run_id,
      status: row.status,
      current_step: row.current_step,
      period_from: row.period_from,
      period_to_exclusive: row.period_to,
      report,
    },
    isError: false,
  };
}

/** The database's view, corrected by the engine's if the run died without recording why. */
export async function withEngineCheck(row: RunRow): Promise<RunRow> {
  if (ENDED.includes(row.status)) return row;
  const engine = await engineStatus(row.run_id);
  if (engine !== "errored" && engine !== "terminated") return row;
  return { ...row, status: "failed", error: "The report job stopped unexpectedly before it finished." };
}

/** A run as a task. */
export function toTask(row: RunRow): DetailedTask {
  const base = {
    taskId: row.run_id,
    createdAt: row.started_at,
    lastUpdatedAt: row.updated_at,
    // The run's row is kept, so the task doesn't expire on its own.
    ttlMs: null,
    pollIntervalMs: POLL_INTERVAL_MS,
  };
  if (row.report_orders !== null && (row.status === "awaiting_approval" || row.status === "published" || row.status === "expired")) {
    return { ...base, status: "completed", statusMessage: "The report is ready.", result: reportResult(row) };
  }
  switch (row.status) {
    case "running":
    case "awaiting_approval":
      if (row.current_step === AWAITING_CONFIRMATION) {
        return { ...base, status: "input_required", statusMessage: progress(row), inputRequests: { [CONFIRM_KEY]: confirmationRequest(row) } };
      }
      return { ...base, status: "working", statusMessage: progress(row) };
    case "refused":
      if (row.current_step === CANCELLED_STEP) return { ...base, status: "cancelled", statusMessage: row.error ?? "The report was cancelled." };
      return failed(base, row.error ?? "The report was not built.");
    default:
      return failed(base, row.error ?? "The report failed.");
  }
}

function failed(base: Omit<DetailedTask, "status">, reason: string): DetailedTask {
  // -32603: the work itself failed; the reason is written for the user.
  return { ...base, status: "failed", statusMessage: reason, error: { code: -32603, message: reason } };
}
