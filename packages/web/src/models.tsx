// The models the server's engines offer are read once when the page opens. A model pulled into an engine later
// (Apollo, Ollama) shows up when any model menu's "Refresh models" reads the list again; every menu shares it.

import { createContext, useContext, useState } from "react";

/** Reads the model list again and returns how many there are now. */
export const RefreshModelsContext = createContext<() => Promise<number>>(async () => 0);

/** The foot of a model menu: read the engines' models again, staying open so the new ones can be picked. */
export function RefreshModels() {
  const refresh = useContext(RefreshModelsContext);
  const [state, setState] = useState<"idle" | "busy" | string>("idle");
  return (
    <div className="menu-custom">
      <button
        className="btn small"
        type="button"
        disabled={state === "busy"}
        onClick={() => {
          setState("busy");
          refresh().then(
            (n) => setState(`${n} model${n === 1 ? "" : "s"}`),
            () => setState("Couldn't reach the server"),
          );
        }}
      >
        {state === "busy" ? "Refreshing…" : "Refresh models"}
      </button>
      {state !== "idle" && state !== "busy" && <span className="muted menu-note">{state}</span>}
    </div>
  );
}
