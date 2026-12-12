import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { KpiCard } from "./KpiCard.js";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <KpiCard />
  </StrictMode>,
);
