// Entry point: scripts/build-widgets.ts bundles this, React and the ext-apps
// code into one HTML file, served as ui://stockroom/sales-chart.html.
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../shared/theme.css";
import { SalesChart } from "./SalesChart";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing #root");
createRoot(root).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
