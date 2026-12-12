import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { KpiDashboard } from "./KpiDashboard.js";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiDashboard />
  </StrictMode>,
);
