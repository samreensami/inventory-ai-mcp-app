// The widgets the server offers, as MCP Apps ui:// resources.
//
// Each one is a self-contained HTML file built by `npm run build:widgets`
// (React and all its code inlined), imported here as a string at build time.
// A tool names its widget in _meta.ui.resourceUri; a host that supports MCP
// Apps reads the resource and renders it in a sandboxed iframe, then hands it
// the tool's result. A host without MCP Apps ignores all of this and shows the
// tool's text summary instead.
//
// The HTML holds no company's data: every company gets the same bytes, and
// the data only ever arrives in tool results, which the tenant checks guard.
// No CSP domains are declared, so the widget can reach nothing outside itself.
import type { McpServer } from "@modelcontextprotocol/server";
import { RESOURCE_MIME_TYPE, registerAppResource } from "@modelcontextprotocol/ext-apps/server";
import orderFormHtml from "../../dist/widgets/order-form/index.html?raw";
import ordersTableHtml from "../../dist/widgets/orders-table/index.html?raw";
import salesChartHtml from "../../dist/widgets/sales-chart/index.html?raw";
import taskStatusHtml from "../../dist/widgets/task-status/index.html?raw";

export interface Widget {
  uri: string;
  name: string;
  description: string;
  html: string;
}

export const ORDERS_TABLE: Widget = {
  uri: "ui://stockroom/orders-table.html",
  name: "Orders table",
  description: "The orders table, shown for list_orders: individual orders (number, date, customer, lines, total) that the user can scroll and extend with Show more.",
  html: ordersTableHtml,
};

export const SALES_CHART: Widget = {
  uri: "ui://stockroom/sales-chart.html",
  name: "Sales chart",
  description: "The sales chart, shown for get_sales_summary: revenue as columns by month (a trend) or bars by product or customer (a ranking), with a switch between the three.",
  html: salesChartHtml,
};

export const ORDER_FORM: Widget = {
  uri: "ui://stockroom/order-form.html",
  name: "Order form",
  description: "The order form, shown for prepare_order: the user picks the customer, date, products and quantities and clicks Place order, which calls create_order.",
  html: orderFormHtml,
};

// Step 14.
export const TASK_STATUS: Widget = {
  uri: "ui://stockroom/task-status.html",
  name: "Report status",
  description: "The report status, shown for generate_sales_report: the report's progress while it runs (or that it waits for the user's confirmation), then its totals and top products.",
  html: taskStatusHtml,
};

export const WIDGETS: readonly Widget[] = [ORDERS_TABLE, SALES_CHART, ORDER_FORM, TASK_STATUS];

/** Registers every widget's ui:// resource on one request's server. */
export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description, mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
    }));
  }
}
