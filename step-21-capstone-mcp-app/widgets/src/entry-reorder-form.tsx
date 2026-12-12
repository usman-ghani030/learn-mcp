import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ReorderForm } from "./ReorderForm.js";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <ReorderForm />
  </StrictMode>,
);
