import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { applyTheme } from "./Workspace.tsx";
import "./styles.css";
import "./highlight.css";

try {
  applyTheme((localStorage.getItem("athena-theme") as "system" | "light" | "dark") || "system");
} catch {
  /* private window: follow the device */
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
