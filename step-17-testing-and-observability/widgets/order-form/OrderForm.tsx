// The order form for prepare_order's result.
//
// prepare_order saves nothing: it sends the company's customers and products
// and the draft the model filled in. The user checks and completes the order
// here, and "Place order" calls create_order through the host:
//
//     widget --callServerTool--> host --tools/call create_order--> /mcp
//
// The host sends that call with the user's own token, so the server checks
// the company, the membership and the sales:write scope exactly as when the
// model calls create_order. The widget never sends a company or user: it
// doesn't have one. It sends the customer's email (unique within a company),
// the date and the lines, and the server prices each line itself.
//
// create_order isn't idempotent (two calls, two orders), so the button works
// once: it is disabled while the call runs, and the form locks after it.
//
// Names from the server are rendered as React text and <option> labels, which
// are escaped, never parsed as markup.
import { type App } from "@modelcontextprotocol/ext-apps/react";
import { type FormEvent, useCallback, useId, useMemo, useState } from "react";
import { formatMoney } from "../shared/format";
import { ErrorMessage, Loading, Note } from "../shared/Status";
import { type ToolResultLike, errorOf, structuredOf, textOf } from "../shared/toolResult";
import { useStockroomApp } from "../shared/useStockroomApp";
import "./order-form.css";

interface Customer {
  name: string;
  email: string;
}

interface Product {
  name: string;
  list_price: number;
}

interface Choices {
  customers: Customer[];
  products: Product[];
  draft: { customer: string | null; order_date: string | null; items: { product: string; quantity: number }[] };
  canCreate: boolean;
}

interface Line {
  key: number;
  product: string; // a product name from the list, or "" before one is picked
  quantity: number;
}

interface CreatedOrder {
  order_no: string;
  customer: string;
  order_date: string;
  total: number;
}

const MAX_LINES = 50;
const MAX_QUANTITY = 10_000;

const isString = (value: unknown): value is string => typeof value === "string";

/** Checks prepare_order's structured result before the form uses it. */
function readChoices(result: ToolResultLike): Choices | null {
  const data = structuredOf(result);
  if (!data || !Array.isArray(data.customers) || !Array.isArray(data.products)) return null;
  const customers = data.customers.filter((c): c is Customer => isString(c?.name) && isString(c?.email));
  const products = data.products.filter((p): p is Product => isString(p?.name) && typeof p?.list_price === "number");
  const draft = (data.draft ?? {}) as Record<string, unknown>;
  const items = Array.isArray(draft.items)
    ? draft.items.filter((i): i is { product: string; quantity: number } => isString(i?.product) && typeof i?.quantity === "number")
    : [];
  return {
    customers,
    products,
    draft: {
      customer: isString(draft.customer) ? draft.customer : null,
      order_date: isString(draft.order_date) ? draft.order_date : null,
      items,
    },
    canCreate: data.can_create === true,
  };
}

function readCreated(result: ToolResultLike): CreatedOrder | null {
  const data = structuredOf(result);
  if (!data || !isString(data.order_no) || !isString(data.customer) || !isString(data.order_date) || typeof data.total !== "number") return null;
  return { order_no: data.order_no, customer: data.customer, order_date: data.order_date, total: data.total };
}

/** Today and tomorrow in UTC, as create_order checks them. */
function utcDate(offsetDays = 0): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

let nextKey = 1;

/** The form's starting values: the model's draft, matched against the company's own lists. */
function startingValues(choices: Choices) {
  const draftCustomer = choices.draft.customer;
  const customer = draftCustomer
    ? choices.customers.find((c) => same(c.email, draftCustomer) || same(c.name, draftCustomer))
    : undefined;
  const lines: Line[] = [];
  const unmatched: string[] = [];
  for (const item of choices.draft.items) {
    const product = choices.products.find((p) => same(p.name, item.product));
    if (!product) unmatched.push(item.product);
    else if (!lines.some((l) => l.product === product.name)) {
      lines.push({ key: nextKey++, product: product.name, quantity: Math.min(Math.max(item.quantity, 1), MAX_QUANTITY) });
    }
  }
  if (lines.length === 0) lines.push({ key: nextKey++, product: "", quantity: 1 });
  return {
    customerEmail: customer?.email ?? "",
    customerUnmatched: draftCustomer && !customer ? draftCustomer : null,
    date: choices.draft.order_date ?? utcDate(),
    lines,
    unmatched,
  };
}

type Submit =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "failed"; message: string } // nothing was saved: the user may fix and try again
  | { kind: "unknown"; message: string } // it may have been saved: don't offer a blind retry
  | { kind: "done"; order: CreatedOrder };

function Form({ app, choices, locale }: { app: App; choices: Choices; locale?: string }) {
  const start = useMemo(() => startingValues(choices), [choices]);
  const [customerEmail, setCustomerEmail] = useState(start.customerEmail);
  const [date, setDate] = useState(start.date);
  const [lines, setLines] = useState<Line[]>(start.lines);
  const [submit, setSubmit] = useState<Submit>({ kind: "idle" });
  const id = useId();

  const prices = useMemo(() => new Map(choices.products.map((p) => [p.name, p.list_price])), [choices.products]);
  const estimate = lines.reduce((sum, l) => sum + (prices.get(l.product) ?? 0) * l.quantity, 0);
  const chosen = new Set(lines.map((l) => l.product).filter(Boolean));

  const problems: string[] = [];
  if (!customerEmail) problems.push("Choose a customer.");
  if (lines.some((l) => !l.product)) problems.push("Choose a product on every line, or remove the empty line.");
  if (lines.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > MAX_QUANTITY)) {
    problems.push(`Each quantity must be a whole number from 1 to ${MAX_QUANTITY.toLocaleString(locale)}.`);
  }
  if (!date || date > utcDate(1)) problems.push("The order date can't be in the future.");

  const locked = submit.kind === "sending" || submit.kind === "done" || submit.kind === "unknown";
  const canSubmit = choices.canCreate && problems.length === 0 && !locked;

  function updateLine(key: number, change: Partial<Line>) {
    setLines((current) => current.map((l) => (l.key === key ? { ...l, ...change } : l)));
  }

  async function placeOrder(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmit({ kind: "sending" });
    try {
      const result = await app.callServerTool({
        name: "create_order",
        arguments: { customer: customerEmail, order_date: date, items: lines.map((l) => ({ product: l.product, quantity: l.quantity })) },
      });
      const failure = errorOf(result);
      if (failure) {
        // create_order's own wording tells us which: "Nothing was saved" or "may not have been saved".
        setSubmit(/may not have been saved/i.test(failure) ? { kind: "unknown", message: failure } : { kind: "failed", message: failure });
        return;
      }
      const order = readCreated(result);
      if (!order) {
        setSubmit({ kind: "unknown", message: `The order was sent, but the reply couldn't be read: ${textOf(result) || "no details"}` });
        return;
      }
      setSubmit({ kind: "done", order });
      // Tell the model, without a chat message, so it doesn't record the same order again.
      // No customer name: this text reaches the model as the widget's own words, with no data label.
      void app
        .updateModelContext({
          content: [
            {
              type: "text",
              text: `The user placed order ${order.order_no} on ${order.order_date}, total ${order.total}, from the order form. Don't create it again.`,
            },
          ],
        })
        .catch(() => {});
    } catch (cause) {
      // The call itself failed (the host or the network): we can't know whether the server saved it.
      const reason = cause instanceof Error ? cause.message : "the call failed";
      setSubmit({
        kind: "unknown",
        message: `The order may or may not have been saved (${reason}). Ask to list today's orders for this customer before trying again.`,
      });
    }
  }

  if (submit.kind === "done") {
    const { order } = submit;
    return (
      <div className="form-done" role="status">
        <strong>Order {order.order_no} placed.</strong> {order.customer}, {order.order_date}, total {formatMoney(order.total, locale)}.
      </div>
    );
  }

  return (
    <form className="form" onSubmit={(e) => void placeOrder(e)} aria-label="New order">
      {!choices.canCreate && <Note message="This connection can't create orders yet, because it hasn't been given that permission. Ask in the chat to place the order, and allow it when the app asks." />}

      <div className="form-row">
        <label htmlFor={`${id}-customer`}>Customer</label>
        <select id={`${id}-customer`} value={customerEmail} onChange={(e) => setCustomerEmail(e.target.value)} disabled={locked}>
          <option value="">Choose a customer…</option>
          {choices.customers.map((c) => (
            <option key={c.email} value={c.email}>
              {c.name} ({c.email})
            </option>
          ))}
        </select>
        {start.customerUnmatched && !customerEmail && (
          <p className="form-hint">“{start.customerUnmatched}” isn’t one of your customers. Choose one from the list.</p>
        )}
      </div>

      <div className="form-row">
        <label htmlFor={`${id}-date`}>Order date</label>
        <input id={`${id}-date`} type="date" value={date} max={utcDate(1)} min="2000-01-01" onChange={(e) => setDate(e.target.value)} disabled={locked} />
      </div>

      <fieldset className="form-lines" disabled={locked}>
        <legend>Products</legend>
        {lines.map((line, index) => (
          <div className="form-line" key={line.key}>
            <select
              aria-label={`Product on line ${index + 1}`}
              value={line.product}
              onChange={(e) => updateLine(line.key, { product: e.target.value })}
            >
              <option value="">Choose a product…</option>
              {choices.products.map((p) => (
                // A product already on another line can't be picked twice.
                <option key={p.name} value={p.name} disabled={chosen.has(p.name) && p.name !== line.product}>
                  {p.name} · {formatMoney(p.list_price, locale)}
                </option>
              ))}
            </select>
            <input
              aria-label={`Quantity on line ${index + 1}`}
              type="number"
              min={1}
              max={MAX_QUANTITY}
              step={1}
              value={Number.isFinite(line.quantity) ? line.quantity : ""}
              onChange={(e) => updateLine(line.key, { quantity: e.target.valueAsNumber })}
            />
            <button
              type="button"
              className="form-remove"
              aria-label={`Remove line ${index + 1}`}
              onClick={() => setLines((current) => current.filter((l) => l.key !== line.key))}
              disabled={lines.length === 1}
            >
              ×
            </button>
          </div>
        ))}
        {start.unmatched.length > 0 && (
          <p className="form-hint">Not in your product list, so left out: {start.unmatched.join(", ")}.</p>
        )}
        <button
          type="button"
          onClick={() => setLines((current) => [...current, { key: nextKey++, product: "", quantity: 1 }])}
          disabled={lines.length >= MAX_LINES || chosen.size >= choices.products.length}
        >
          Add a product
        </button>
      </fieldset>

      <div className="form-footer">
        <span>
          Estimated total <strong>{formatMoney(estimate, locale)}</strong>
          <span className="form-muted"> at today’s list prices; the server prices the order when it is placed.</span>
        </span>
        <button type="submit" className="form-submit" disabled={!canSubmit}>
          {submit.kind === "sending" ? "Placing order…" : "Place order"}
        </button>
      </div>

      {submit.kind === "idle" && problems.length > 0 && choices.canCreate && (
        <ul className="form-problems">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
      {(submit.kind === "failed" || submit.kind === "unknown") && <ErrorMessage message={submit.message} />}
    </form>
  );
}

type View = { kind: "waiting" } | { kind: "error"; message: string } | { kind: "cancelled" } | { kind: "ready"; choices: Choices };

export function OrderForm() {
  const [view, setView] = useState<View>({ kind: "waiting" });

  const onAppCreated = useCallback((app: App) => {
    app.ontoolresult = (result) => {
      const error = errorOf(result);
      if (error) return setView({ kind: "error", message: error });
      const choices = readChoices(result);
      setView(choices ? { kind: "ready", choices } : { kind: "error", message: "prepare_order returned data this form can't read." });
    };
    app.ontoolcancelled = () => setView({ kind: "cancelled" });
  }, []);

  const { app, error, insets } = useStockroomApp("StockroomOrderForm", onAppCreated);
  const locale = app?.getHostContext()?.locale;
  const style = { paddingTop: insets.top, paddingRight: insets.right, paddingBottom: insets.bottom, paddingLeft: insets.left };

  if (error) return <div style={style}><ErrorMessage message={`Couldn't connect to the host: ${error.message}`} /></div>;
  if (view.kind === "waiting" || !app) return <div style={style}><Loading label="Loading the order form" /></div>;
  if (view.kind === "error") return <div style={style}><ErrorMessage message={view.message} /></div>;
  if (view.kind === "cancelled") return <div style={style}><Note message="The order form was cancelled." /></div>;

  const { choices } = view;
  if (choices.customers.length === 0 || choices.products.length === 0) {
    return <div style={style}><Note message="An order needs at least one customer and one product, and this company doesn't have both yet." /></div>;
  }
  return (
    <div style={style}>
      <Form app={app} choices={choices} locale={locale} />
    </div>
  );
}
