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

export interface Widget {
  uri: string;
  name: string;
  description: string;
  html: string;
}

export const ORDERS_TABLE: Widget = {
  uri: "ui://stockroom/orders-table.html",
  name: "Orders table",
  description: "An interactive table of the company's orders, for list_orders results, with a Show more button.",
  html: ordersTableHtml,
};

export const SALES_CHART: Widget = {
  uri: "ui://stockroom/sales-chart.html",
  name: "Sales chart",
  description: "A chart of the company's revenue by month, product or customer, for get_sales_summary results.",
  html: salesChartHtml,
};

export const ORDER_FORM: Widget = {
  uri: "ui://stockroom/order-form.html",
  name: "Order form",
  description: "A form to check and place a new order, for prepare_order results. It places the order with create_order.",
  html: orderFormHtml,
};

export const WIDGETS: readonly Widget[] = [ORDERS_TABLE, SALES_CHART, ORDER_FORM];

/** Registers every widget's ui:// resource on one request's server. */
export function registerWidgetResources(server: McpServer): void {
  for (const widget of WIDGETS) {
    registerAppResource(server, widget.name, widget.uri, { description: widget.description, mimeType: RESOURCE_MIME_TYPE }, async () => ({
      contents: [{ uri: widget.uri, mimeType: RESOURCE_MIME_TYPE, text: widget.html }],
    }));
  }
}
