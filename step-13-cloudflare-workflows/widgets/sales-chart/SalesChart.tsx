// The sales chart for get_sales_summary's result.
//
// By month it draws revenue as columns in time order; by product or customer
// it draws ranked horizontal bars. The Month / Product / Customer switch calls
// get_sales_summary again through the host (callServerTool) with the same
// dates, so the server checks the caller's company for that call too.
//
// Every label (product and customer names) is React text, inside SVG <text>
// or HTML, so it is escaped and never read as markup.
import { type App } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useRef, useState } from "react";
import { formatCount, formatDate, formatMoney } from "../shared/format";
import { ErrorMessage, Loading, Note } from "../shared/Status";
import { type ToolResultLike, errorOf, structuredOf } from "../shared/toolResult";
import { useStockroomApp } from "../shared/useStockroomApp";
import "./sales-chart.css";

const GROUP_BY = ["month", "product", "customer"] as const;
type GroupBy = (typeof GROUP_BY)[number];

interface Bar {
  label: string;
  revenue: number;
  /** Orders (month, customer) or units (product), for the tooltip and the table. */
  count: number;
  countLabel: "orders" | "units";
}

interface Summary {
  groupBy: GroupBy;
  from: string | null;
  to: string | null;
  totals: { orders: number; revenue: number; average_order_value: number };
  bars: Bar[];
  truncated: boolean;
}

function isGroupBy(value: unknown): value is GroupBy {
  return typeof value === "string" && (GROUP_BY as readonly string[]).includes(value);
}

/** Checks get_sales_summary's structured result and turns its rows into bars. */
function readSummary(result: ToolResultLike): Summary | null {
  const data = structuredOf(result);
  if (!data || !isGroupBy(data.group_by) || !Array.isArray(data.rows)) return null;
  const totals = data.totals as Record<string, unknown> | undefined;
  if (typeof totals?.orders !== "number" || typeof totals.revenue !== "number" || typeof totals.average_order_value !== "number") return null;
  const groupBy = data.group_by;
  const countKey = groupBy === "product" ? "units" : "orders";
  const bars: Bar[] = [];
  for (const row of data.rows) {
    const r = row as Record<string, unknown>;
    const label = r[groupBy];
    if (typeof label !== "string" || typeof r.revenue !== "number") return null;
    bars.push({ label, revenue: r.revenue, count: typeof r[countKey] === "number" ? r[countKey] : 0, countLabel: countKey });
  }
  return {
    groupBy,
    from: typeof data.from === "string" ? data.from : null,
    to: typeof data.to === "string" ? data.to : null,
    totals: { orders: totals.orders, revenue: totals.revenue, average_order_value: totals.average_order_value },
    bars,
    truncated: data.truncated === true,
  };
}

/** YYYY-MM as a short month name ("Mar 2026"). */
function monthLabel(month: string, locale?: string): string {
  const date = new Date(`${month}-01T00:00:00Z`);
  if (Number.isNaN(date.getTime())) return month;
  return new Intl.DateTimeFormat(locale, { month: "short", year: "numeric", timeZone: "UTC" }).format(date);
}

function compact(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }).format(value);
}

/** Revenue per month as columns, oldest first. */
function MonthColumns({ bars, locale }: { bars: Bar[]; locale?: string }) {
  const width = 560;
  const height = 220;
  const pad = { top: 16, right: 8, bottom: 36, left: 48 };
  const max = Math.max(...bars.map((b) => b.revenue), 0) || 1;
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const slot = plotW / bars.length;
  const barW = Math.max(4, Math.min(48, slot * 0.7));
  const ticks = [0, 0.5, 1].map((f) => f * max);
  // Too many months to name each one: label every second or third.
  const every = Math.ceil(bars.length / 8);

  return (
    <svg className="chart-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Revenue by month">
      {ticks.map((tick) => {
        const y = pad.top + plotH - (tick / max) * plotH;
        return (
          <g key={tick}>
            <line className="chart-grid" x1={pad.left} x2={width - pad.right} y1={y} y2={y} />
            <text className="chart-axis" x={pad.left - 6} y={y} textAnchor="end" dominantBaseline="middle">
              {compact(tick, locale)}
            </text>
          </g>
        );
      })}
      {bars.map((bar, i) => {
        const h = (bar.revenue / max) * plotH;
        const x = pad.left + i * slot + (slot - barW) / 2;
        return (
          <g key={bar.label}>
            <rect className="chart-bar" x={x} y={pad.top + plotH - h} width={barW} height={Math.max(h, 1)} rx={3}>
              <title>{`${monthLabel(bar.label, locale)}: ${formatMoney(bar.revenue, locale)} from ${formatCount(bar.count, locale)} ${bar.countLabel}`}</title>
            </rect>
            {i % every === 0 && (
              <text className="chart-axis" x={x + barW / 2} y={height - pad.bottom + 16} textAnchor="middle">
                {monthLabel(bar.label, locale)}
              </text>
            )}
          </g>
        );
      })}
    </svg>
  );
}

/** Products or customers, ranked, as horizontal bars. Names wrap rather than being cut. */
function RankedBars({ bars, locale }: { bars: Bar[]; locale?: string }) {
  const max = Math.max(...bars.map((b) => b.revenue), 0) || 1;
  return (
    <ol className="ranked">
      {bars.map((bar) => (
        <li key={bar.label}>
          <span className="ranked-label">{bar.label}</span>
          <span className="ranked-track" aria-hidden="true">
            <span className="ranked-bar" style={{ width: `${Math.max((bar.revenue / max) * 100, 1)}%` }} />
          </span>
          <span className="ranked-value">{formatMoney(bar.revenue, locale)}</span>
        </li>
      ))}
    </ol>
  );
}

type View = { kind: "waiting" } | { kind: "error"; message: string } | { kind: "cancelled" } | { kind: "ready"; summary: Summary };

export function SalesChart() {
  const [view, setView] = useState<View>({ kind: "waiting" });
  const [switching, setSwitching] = useState(false);
  const [switchError, setSwitchError] = useState<string | null>(null);
  // The model's limit, kept for the switch (dates come back in the result itself).
  const limit = useRef<number | undefined>(undefined);

  const onAppCreated = useCallback((app: App) => {
    app.ontoolinput = ({ arguments: args }) => {
      limit.current = typeof args?.limit === "number" ? args.limit : undefined;
    };
    app.ontoolresult = (result) => {
      setSwitchError(null);
      const error = errorOf(result);
      if (error) return setView({ kind: "error", message: error });
      const summary = readSummary(result);
      setView(summary ? { kind: "ready", summary } : { kind: "error", message: "get_sales_summary returned data this chart can't read." });
    };
    app.ontoolcancelled = () => setView({ kind: "cancelled" });
  }, []);

  const { app, error, insets } = useStockroomApp("StockroomSalesChart", onAppCreated);
  const locale = app?.getHostContext()?.locale;

  async function switchTo(groupBy: GroupBy, current: Summary) {
    if (!app || groupBy === current.groupBy) return;
    setSwitching(true);
    setSwitchError(null);
    try {
      const result = await app.callServerTool({
        name: "get_sales_summary",
        arguments: {
          group_by: groupBy,
          ...(current.from && { from: current.from }),
          ...(current.to && { to: current.to }),
          ...(limit.current !== undefined && { limit: limit.current }),
        },
      });
      const failure = errorOf(result);
      const next = failure ? null : readSummary(result);
      if (!next) return setSwitchError(failure ?? "get_sales_summary returned data this chart can't read.");
      setView({ kind: "ready", summary: next });
      void app
        .updateModelContext({ content: [{ type: "text", text: `The sales chart now shows revenue by ${groupBy}.` }] })
        .catch(() => {});
    } catch (cause) {
      setSwitchError(cause instanceof Error ? cause.message : "Couldn't switch the chart.");
    } finally {
      setSwitching(false);
    }
  }

  const style = { paddingTop: insets.top, paddingRight: insets.right, paddingBottom: insets.bottom, paddingLeft: insets.left };
  if (error) return <div style={style}><ErrorMessage message={`Couldn't connect to the host: ${error.message}`} /></div>;
  if (view.kind === "waiting") return <div style={style}><Loading label="Loading the sales chart" /></div>;
  if (view.kind === "error") return <div style={style}><ErrorMessage message={view.message} /></div>;
  if (view.kind === "cancelled") return <div style={style}><Note message="The sales summary was cancelled." /></div>;

  const { summary } = view;
  const period =
    summary.from || summary.to
      ? `${summary.from ? formatDate(summary.from, locale) : "first order"} – ${summary.to ? formatDate(summary.to, locale) : "latest order"}`
      : "All time";

  return (
    <section className="chart" style={style} aria-label="Sales summary">
      <header className="chart-header">
        <dl className="chart-totals">
          <div>
            <dt>Revenue</dt>
            <dd>{formatMoney(summary.totals.revenue, locale)}</dd>
          </div>
          <div>
            <dt>Orders</dt>
            <dd>{formatCount(summary.totals.orders, locale)}</dd>
          </div>
          <div>
            <dt>Average order</dt>
            <dd>{formatMoney(summary.totals.average_order_value, locale)}</dd>
          </div>
        </dl>
        <div className="chart-switch" role="group" aria-label="Group by">
          {GROUP_BY.map((g) => (
            <button
              key={g}
              type="button"
              aria-pressed={summary.groupBy === g}
              disabled={switching}
              onClick={() => void switchTo(g, summary)}
            >
              {g === "month" ? "Month" : g === "product" ? "Product" : "Customer"}
            </button>
          ))}
        </div>
      </header>
      <p className="chart-period">{period}</p>

      {summary.bars.length === 0 ? (
        <Note message="No sales in this period." />
      ) : summary.groupBy === "month" ? (
        <MonthColumns bars={summary.bars} locale={locale} />
      ) : (
        <RankedBars bars={summary.bars} locale={locale} />
      )}

      {summary.truncated && <Note message={`Showing the first ${summary.bars.length} groups. Ask for a higher limit or fewer dates to see more.`} />}
      {switchError && <ErrorMessage message={switchError} />}

      {/* The same numbers as a table, for screen readers. */}
      <table className="sr-visually-hidden">
        <caption>Revenue by {summary.groupBy}</caption>
        <thead>
          <tr>
            <th scope="col">{summary.groupBy}</th>
            <th scope="col">Revenue</th>
            <th scope="col">{summary.bars[0]?.countLabel ?? "orders"}</th>
          </tr>
        </thead>
        <tbody>
          {summary.bars.map((bar) => (
            <tr key={bar.label}>
              <td>{summary.groupBy === "month" ? monthLabel(bar.label, locale) : bar.label}</td>
              <td>{formatMoney(bar.revenue, locale)}</td>
              <td>{formatCount(bar.count, locale)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
