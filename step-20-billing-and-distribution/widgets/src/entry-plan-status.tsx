import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { PlanStatus } from "./PlanStatus.js";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PlanStatus />
  </StrictMode>,
);
