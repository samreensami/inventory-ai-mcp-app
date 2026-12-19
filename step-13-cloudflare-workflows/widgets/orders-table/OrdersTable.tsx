// The orders table for list_orders' result.
//
// Data arrives two ways, both through the standard MCP Apps API:
//   - the host sends list_orders' result (ontoolresult) and the arguments the
//     model called it with (ontoolinput);
//   - "Show more" calls list_orders again through the host (callServerTool),
//     with the same filters and next_cursor. That call reaches /mcp with the
//     user's own token, so the server checks the company again, exactly as for
//     the model's call. The widget never sends a company: it doesn't know one.
//
// Every value from the server (customer names especially) is rendered as React
// text, which escapes it: an order for a customer called "<script>" shows those
// characters, it never runs them.
import { type App } from "@modelcontextprotocol/ext-apps/react";
import { useCallback, useRef, useState } from "react";
import { formatCount, formatDate, formatMoney } from "../shared/format";
import { ErrorMessage, Loading, Note } from "../shared/Status";
import { type ToolResultLike, errorOf, structuredOf } from "../shared/toolResult";
import { useStockroomApp } from "../shared/useStockroomApp";
import "./orders-table.css";

/** One order, as list_orders' outputSchema gives it. */
interface Order {
  order_id: string;
  order_no: string;
  order_date: string;
  customer: string;
  lines: number;
  total: number;
}

interface OrdersPage {
  orders: Order[];
  next_cursor: string | null;
  matching: { orders: number; revenue: number };
}

/** The filters the model used. "Show more" sends the same ones, as list_orders requires. */
type Filters = Partial<Record<"from" | "to" | "customer" | "product", string>> & { page_size?: number };

const FILTER_KEYS = ["from", "to", "customer", "product"] as const;

function isOrder(value: unknown): value is Order {
  if (typeof value !== "object" || value === null) return false;
  const o = value as Record<string, unknown>;
  return (
    typeof o.order_id === "string" &&
    typeof o.order_no === "string" &&
    typeof o.order_date === "string" &&
    typeof o.customer === "string" &&
    typeof o.lines === "number" &&
    typeof o.total === "number"
  );
}

/** Checks the structured result really is a page of orders before showing it. */
function readPage(result: ToolResultLike): OrdersPage | null {
  const data = structuredOf(result);
  if (!data || !Array.isArray(data.orders) || !data.orders.every(isOrder)) return null;
  const matching = data.matching as { orders?: unknown; revenue?: unknown } | undefined;
  if (typeof matching?.orders !== "number" || typeof matching.revenue !== "number") return null;
  const cursor = data.next_cursor;
  return {
    orders: data.orders,
    next_cursor: typeof cursor === "string" ? cursor : null,
    matching: { orders: matching.orders, revenue: matching.revenue },
  };
}

function readFilters(args: Record<string, unknown> | undefined): Filters {
  const filters: Filters = {};
  for (const key of FILTER_KEYS) {
    const value = args?.[key];
    if (typeof value === "string" && value !== "") filters[key] = value;
  }
  if (typeof args?.page_size === "number") filters.page_size = args.page_size;
  return filters;
}

type View =
  | { kind: "waiting" }
  | { kind: "error"; message: string }
  | { kind: "cancelled" }
  | { kind: "ready"; page: OrdersPage };

export function OrdersTable() {
  const [view, setView] = useState<View>({ kind: "waiting" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<string | null>(null);
  // A ref, not state: the filters only matter when "Show more" is clicked.
  const filters = useRef<Filters>({});

  const onAppCreated = useCallback((app: App) => {
    app.ontoolinput = ({ arguments: args }) => {
      filters.current = readFilters(args);
    };
    app.ontoolresult = (result) => {
      setMoreError(null);
      const error = errorOf(result);
      if (error) return setView({ kind: "error", message: error });
      const page = readPage(result);
      setView(page ? { kind: "ready", page } : { kind: "error", message: "list_orders returned data this table can't read." });
    };
    app.ontoolcancelled = () => setView({ kind: "cancelled" });
  }, []);

  const { app, error, insets } = useStockroomApp("StockroomOrdersTable", onAppCreated);
  const locale = app?.getHostContext()?.locale;

  async function showMore(page: OrdersPage) {
    if (!app || !page.next_cursor) return;
    setLoadingMore(true);
    setMoreError(null);
    try {
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { ...filters.current, cursor: page.next_cursor },
      });
      const failure = errorOf(result);
      const next = failure ? null : readPage(result);
      if (!next) {
        setMoreError(failure ?? "list_orders returned data this table can't read.");
        return;
      }
      const orders = [...page.orders, ...next.orders];
      setView({ kind: "ready", page: { ...next, orders } });
      // Tell the model, without a chat message, how much the user has now seen.
      void app
        .updateModelContext({
          content: [{ type: "text", text: `The orders table now shows ${orders.length} of ${next.matching.orders} matching orders.` }],
        })
        .catch(() => {});
    } catch (cause) {
      setMoreError(cause instanceof Error ? cause.message : "Couldn't load more orders.");
    } finally {
      setLoadingMore(false);
    }
  }

  const style = { paddingTop: insets.top, paddingRight: insets.right, paddingBottom: insets.bottom, paddingLeft: insets.left };

  if (error) return <div style={style}><ErrorMessage message={`Couldn't connect to the host: ${error.message}`} /></div>;
  if (view.kind === "waiting") return <div style={style}><Loading label="Loading orders" /></div>;
  if (view.kind === "error") return <div style={style}><ErrorMessage message={view.message} /></div>;
  if (view.kind === "cancelled") return <div style={style}><Note message="The order list was cancelled." /></div>;

  const { page } = view;
  const active = FILTER_KEYS.filter((key) => filters.current[key] !== undefined);

  return (
    <section className="orders" style={style} aria-label="Orders">
      <header className="orders-header">
        <div>
          <strong>{formatCount(page.matching.orders, locale)}</strong> matching order{page.matching.orders === 1 ? "" : "s"}
          <span className="orders-muted"> · revenue {formatMoney(page.matching.revenue, locale)}</span>
        </div>
        {active.length > 0 && (
          <ul className="orders-filters" aria-label="Filters">
            {active.map((key) => (
              <li key={key}>
                {key}: {filters.current[key]}
              </li>
            ))}
          </ul>
        )}
      </header>

      {page.orders.length === 0 ? (
        <Note message="No orders match these filters." />
      ) : (
        <div className="orders-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col" className="num">Lines</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {page.orders.map((order) => (
                <tr key={order.order_id}>
                  <td className="mono">{order.order_no}</td>
                  <td>{formatDate(order.order_date, locale)}</td>
                  <td className="customer">{order.customer}</td>
                  <td className="num">{formatCount(order.lines, locale)}</td>
                  <td className="num">{formatMoney(order.total, locale)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <footer className="orders-footer">
        <span className="orders-muted">
          Showing {formatCount(page.orders.length, locale)} of {formatCount(page.matching.orders, locale)}
        </span>
        {page.next_cursor && (
          <button type="button" onClick={() => void showMore(page)} disabled={loadingMore}>
            {loadingMore ? "Loading…" : "Show more"}
          </button>
        )}
      </footer>
      {moreError && <ErrorMessage message={moreError} />}
    </section>
  );
}
