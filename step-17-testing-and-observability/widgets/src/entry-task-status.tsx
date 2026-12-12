import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TaskStatus } from "./TaskStatus.js";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
