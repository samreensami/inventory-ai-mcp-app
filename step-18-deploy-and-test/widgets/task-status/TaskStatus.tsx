// The TaskStatus widget, shown for generate_sales_report: the report's
// progress while it runs, then the finished report.
//
// It works the same with and without the Tasks extension, because a task ID
// IS the report's run ID:
//   - a finished result (the task's result, or any result with a report) is shown at once;
//   - otherwise it takes the run ID (structuredContent.run_id, or the task
//     handle's taskId) and follows it with get_report_status through the host
//     (callServerTool), every few seconds, until the run stops changing.
// Only standard MCP Apps calls are used, so it runs in Claude and ChatGPT.
import type { App } from "@modelcontextprotocol/ext-apps";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatCount, formatMoney } from "../shared/format";
import { ErrorMessage, Loading, Note } from "../shared/Status";
import { type ToolResultLike, errorOf, structuredOf } from "../shared/toolResult";
import { useStockroomApp } from "../shared/useStockroomApp";
import "./task-status.css";

const POLL_MS = 3000;
/** Stop asking after 10 minutes; the user can still ask the model for the status. */
const MAX_POLLS = 200;

interface Report {
  orders: number;
  revenue: number;
  by_month: { month: string; revenue: number }[];
  top_products: { product: string; revenue: number }[];
  top_customers: { customer: string; revenue: number }[];
}

interface Run {
  run_id: string;
  status: string;
  current_step: string;
  error: string | null;
  period_from: string;
  period_to_exclusive: string;
  report: Report | null;
}

type View =
  | { kind: "loading" }
  | { kind: "error"; message: string }
  | { kind: "note"; message: string }
  | { kind: "run"; run: Run };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Reads a report only if every field has the right type: a widget never trusts a shape. */
function readReport(value: unknown): Report | null {
  if (!isObject(value)) return null;
  const { orders, revenue, by_month, top_products, top_customers } = value;
  if (typeof orders !== "number" || typeof revenue !== "number") return null;
  if (!Array.isArray(by_month) || !Array.isArray(top_products) || !Array.isArray(top_customers)) return null;
  return value as unknown as Report;
}

/** A run from generate_sales_report's result ({ run_id, ... }) or get_report_status's ({ run: { ... } }). */
function readRun(result: ToolResultLike): Run | null {
  const data = structuredOf(result);
  const run = data && isObject(data.run) ? data.run : data;
  if (!run || typeof run.run_id !== "string" || typeof run.status !== "string") return null;
  return {
    run_id: run.run_id,
    status: run.status,
    current_step: typeof run.current_step === "string" ? run.current_step : "starting",
    error: typeof run.error === "string" ? run.error : null,
    period_from: typeof run.period_from === "string" ? run.period_from : "",
    period_to_exclusive: typeof run.period_to_exclusive === "string" ? run.period_to_exclusive : "",
    report: readReport(run.report),
  };
}

/** The run ID from a task handle (Tasks clients), when there is no structured result yet. */
function taskIdOf(result: unknown): string | null {
  return isObject(result) && typeof result.taskId === "string" ? result.taskId : null;
}

const stillGoing = (run: Run) => run.status === "running" && run.report === null;

export function TaskStatus() {
  const [view, setView] = useState<View>({ kind: "loading" });
  const [runId, setRunId] = useState<string | null>(null);

  const onAppCreated = useCallback((app: App) => {
    app.ontoolresult = (result) => {
      const error = errorOf(result);
      if (error) return setView({ kind: "error", message: error });
      const run = readRun(result);
      if (run) {
        setView({ kind: "run", run });
        if (stillGoing(run)) setRunId(run.run_id);
        return;
      }
      const taskId = taskIdOf(result);
      if (taskId) return setRunId(taskId);
      // The fallback's "confirm first" answer has no run: show its text.
      const text = (result.content ?? []).map((part) => (part.type === "text" ? part.text : "")).join(" ").trim();
      setView({ kind: "note", message: text || "No report was started." });
    };
    app.ontoolcancelled = () => setView({ kind: "note", message: "The request was cancelled." });
  }, []);

  const { app, error, insets } = useStockroomApp("StockroomTaskStatus", onAppCreated);
  const locale = app?.getHostContext()?.locale;

  // Follow the run until it stops changing.
  const polls = useRef(0);
  useEffect(() => {
    if (!app || !runId) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      polls.current += 1;
      try {
        const result = await app.callServerTool({ name: "get_report_status", arguments: { run_id: runId } });
        if (stopped) return;
        const failure = errorOf(result);
        const run = failure ? null : readRun(result);
        if (!run) return setView({ kind: "error", message: failure ?? "get_report_status returned data this widget can't read." });
        setView({ kind: "run", run });
        if (!stillGoing(run)) return;
      } catch (cause) {
        if (stopped) return;
        return setView({ kind: "error", message: cause instanceof Error ? cause.message : "Couldn't check the report." });
      }
      if (polls.current < MAX_POLLS) timer = setTimeout(tick, POLL_MS);
      else setView({ kind: "note", message: "Still running. Ask for the report's status to check again." });
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [app, runId]);

  const style = { paddingTop: insets.top, paddingRight: insets.right, paddingBottom: insets.bottom, paddingLeft: insets.left };
  if (error) return <ErrorMessage message={error.message} />;
  if (view.kind === "loading") return <Loading label="Starting the report" />;
  if (view.kind === "error") return <ErrorMessage message={view.message} />;
  if (view.kind === "note") return <Note message={view.message} />;

  const { run } = view;
  const cancelled = run.status === "refused" && run.current_step === "cancelled";
  return (
    <section className="task" style={style} aria-label="Sales report">
      <header className="task-header">
        <strong>Sales report</strong>
        <span className="task-muted">
          {run.period_from} to {run.period_to_exclusive} (end not included)
        </span>
      </header>

      {stillGoing(run) && (
        <div role="status" aria-live="polite">
          <div className="task-bar" aria-hidden="true">
            <div className="task-bar-fill" />
          </div>
          <span className="task-muted">
            {run.current_step === "waiting for your confirmation" ? "Waiting for you to confirm the period in the chat." : `Working: ${run.current_step}.`}
          </span>
        </div>
      )}

      {cancelled && <Note message={`Cancelled. ${run.error ?? ""}`} />}
      {!cancelled && run.report === null && run.error && <ErrorMessage message={run.error} />}

      {run.report && (
        <>
          <div className="task-totals">
            <div className="task-total">
              <span className="task-muted">Orders</span>
              <strong>{formatCount(run.report.orders, locale)}</strong>
            </div>
            <div className="task-total">
              <span className="task-muted">Revenue</span>
              <strong>{formatMoney(run.report.revenue, locale)}</strong>
            </div>
          </div>
          {run.report.top_products.length > 0 && (
            <>
              <span className="task-muted">Top products</span>
              <ol className="task-list">
                {run.report.top_products.slice(0, 5).map((p) => (
                  <li key={p.product}>
                    {p.product}: {formatMoney(p.revenue, locale)}
                  </li>
                ))}
              </ol>
            </>
          )}
          <p className="task-muted">
            {run.status === "published" ? "Published." : "Ready. A company admin publishes it with approve_report."}
          </p>
        </>
      )}
    </section>
  );
}
