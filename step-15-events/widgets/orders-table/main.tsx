// Entry point: scripts/build-widgets.ts bundles this, React and the ext-apps
// code into one HTML file, served as ui://stockroom/orders-table.html.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { OrdersTable } from "./OrdersTable";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing #root");
createRoot(root).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
