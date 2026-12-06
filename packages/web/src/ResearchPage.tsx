// Research: questions answered from the web with every claim checked against
// its source. A question and its follow-ups form a thread.

import { useCallback, useEffect, useState } from "react";
import type { ResearchRun } from "@athena/core";
import { api, type ResearchThread } from "./api.ts";
import { ResearchIcon } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { ago, modelName } from "./util.ts";
import { RefreshModels } from "./models.tsx";

const DEPTH: Record<string, { label: string; hint: string }> = {
  quick: { label: "Quick", hint: "3 searches, a few pages" },
  standard: { label: "Standard", hint: "5 searches, more pages" },
  thorough: { label: "Thorough", hint: "8 searches, the most pages; slowest" },
};
const STAGES = ["planning", "gathering", "extracting", "verifying", "writing"];
const STAGE_LABEL: Record<string, string> = { planning: "Planning", gathering: "Reading", extracting: "Pulling claims", verifying: "Checking", writing: "Writing" };
const live = (s: string) => s === "queued" || s === "running";

export default function ResearchPage({ models, defaultModel }: { models: string[]; defaultModel?: string }) {
  const [threads, setThreads] = useState<ResearchThread[]>();
  const [openId, setOpenId] = useState<string | undefined>(() => location.pathname.match(/^\/research\/([\w-]+)/)?.[1]);
  const [error, setError] = useState("");
  const refresh = useCallback(() => api.researchThreads().then((r) => setThreads(r.threads)).catch((e: Error) => setError(e.message)), []);
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [refresh]);
  // On a narrow screen the list and the other side take turns: the new-research form shows once it's asked for.
  const [asking, setAsking] = useState(false);
  const open = (id: string | undefined) => {
    history.replaceState(null, "", id ? `/research/${id}` : "/research");
    setOpenId(id);
    setAsking(false);
  };

  return (
    <main className={`card chat notes-page ${openId || asking ? "has-open" : ""}`}>
      <aside className="notes-list">
        <div className="card-head">
          <h2>Research</h2>
          <button className="btn small primary" onClick={() => (open(undefined), setAsking(true))}>
            + New
          </button>
        </div>
        {error && <p className="note error">{error}</p>}
        <nav className="notes-items">
          {threads?.length === 0 && <p className="muted pad">Nothing researched yet.</p>}
          {threads?.map((t) => (
            <button key={t.id} className={`note-item ${t.id === openId ? "active" : ""}`} onClick={() => open(t.id)}>
              <span className="note-item-title">{t.question}</span>
              <span className="note-item-excerpt">{live(t.status) ? `${STAGE_LABEL[t.stage] ?? "Waiting"}: ${t.detail}` : t.status === "done" ? "Finished" : t.status === "cancelled" ? "Cancelled" : `Stopped: ${t.detail}`}</span>
              <span className="note-item-meta">
                {ago(t.updatedAt)}
                {t.runs > 1 ? ` · ${t.runs - 1} follow-up${t.runs > 2 ? "s" : ""}` : ""}
              </span>
            </button>
          ))}
        </nav>
      </aside>
      <section className="notes-editor">
        {openId ? (
          <Thread key={openId} id={openId} onBack={() => open(undefined)} onChanged={refresh} onDeleted={() => (open(undefined), void refresh())} />
        ) : (
          <NewResearch models={models} defaultModel={defaultModel} onBack={() => setAsking(false)} onStarted={(id) => (void refresh(), open(id))} />
        )}
      </section>
    </main>
  );
}

function NewResearch({ models, defaultModel, onBack, onStarted }: { models: string[]; defaultModel?: string; onBack: () => void; onStarted: (id: string) => void }) {
  const [question, setQuestion] = useState("");
  const [depth, setDepth] = useState("standard");
  const [chosen, setModel] = useState("");
  const model = chosen || defaultModel || ""; // the default arrives after the page opens
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const start = async () => {
    setBusy(true);
    setError("");
    try {
      const run = await api.startResearch({ question, depth, model: model || undefined });
      onStarted(run.id);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div className="research-new">
      <button className="btn small notes-back" onClick={onBack}>
        ← Research
      </button>
      <span className="hero-mark tasks-hero">
        <ResearchIcon />
      </span>
      <h2>What should Athena look into?</h2>
      <p className="muted">Athena searches the web, reads the pages, checks every claim against a quote from its source, compares sources, and writes a cited report. It takes a few minutes.</p>
      <textarea className="text-input" rows={3} value={question} onChange={(e) => setQuestion(e.target.value)} placeholder="e.g. What are the trade-offs between SQLite and Postgres for a small self-hosted app?" />
      <div className="field-row">
        <div className="field">
          <span className="label">Depth</span>
          <Menu
            id="research-depth"
            label="Depth"
            className="field-menu"
            value={depth}
            onChange={setDepth}
            options={Object.entries(DEPTH).map(([v, d]) => ({ value: v, label: d.label, hint: d.hint }))}
            trigger={<span className="field-value">{DEPTH[depth]!.label}</span>}
          />
        </div>
        <div className="field">
          <span className="label">Model</span>
          <Menu
            id="research-model"
            label="Model"
            className="field-menu"
            value={model}
            onChange={setModel}
            options={models.map((m) => ({ value: m, label: modelName(m), hint: m.split(":")[0] }))}
            trigger={<span className="field-value">{model ? modelName(model) : "Choose a model"}</span>}
            footer={() => <RefreshModels />}
          />
        </div>
      </div>
      {error && <p className="note error">{error}</p>}
      <button className="btn primary" onClick={start} disabled={!question.trim() || busy}>
        {busy ? "Starting…" : "Start research"}
      </button>
    </div>
  );
}

function Thread({ id, onBack, onChanged, onDeleted }: { id: string; onBack: () => void; onChanged: () => void; onDeleted: () => void }) {
  const [runs, setRuns] = useState<ResearchRun[]>();
  const [shown, setShown] = useState<string>();
  const [followUp, setFollowUp] = useState("");
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState(false);
  const load = useCallback(
    () =>
      api
        .researchThread(id)
        .then((r) => setRuns(r.runs))
        .catch((e: Error) => setError(e.message)),
    [id],
  );
  const running = runs?.some((r) => live(r.status));
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => void load().then(onChanged), 2000);
    return () => clearInterval(t);
  }, [running, load, onChanged]);

  if (!runs) return error ? <p className="note error">{error}</p> : null;
  const run = runs.find((r) => r.id === shown) ?? runs.at(-1)!;
  const ask = async (question: string) => {
    setError("");
    try {
      const r = await api.startResearch({ question, depth: run.depth, model: run.model, parentId: run.id });
      setFollowUp("");
      setShown(r.id);
      await load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="note-editor">
      <div className="note-head">
        <button className="btn small notes-back" onClick={onBack}>
          ← Research
        </button>
        <h2 className="research-title">{runs[0]!.question}</h2>
        {confirm ? (
          <span className="confirm">
            <button className="btn small danger" onClick={() => api.deleteResearch(id).then(onDeleted, (e: Error) => setError(e.message))}>
              Delete
            </button>
            <button className="btn small" onClick={() => setConfirm(false)}>
              Keep
            </button>
          </span>
        ) : (
          <button className="btn small" onClick={() => setConfirm(true)}>
            Delete
          </button>
        )}
      </div>
      {runs.length > 1 && (
        <div className="run-tabs">
          {runs.map((r, i) => (
            <button key={r.id} className={r.id === run.id ? "on" : ""} onClick={() => setShown(r.id)} title={r.question}>
              {i === 0 ? "First question" : `Follow-up ${i}: ${r.question}`}
            </button>
          ))}
        </div>
      )}
      {error && <p className="note error">{error}</p>}
      {live(run.status) ? (
        <div className="research-progress">
          <ol className="stages">
            {STAGES.map((s) => {
              const at = STAGES.indexOf(run.stage);
              const me = STAGES.indexOf(s);
              return (
                <li key={s} className={me < at ? "done" : me === at ? "now" : ""}>
                  {STAGE_LABEL[s]}
                </li>
              );
            })}
          </ol>
          <p className="shimmer">{run.status === "queued" ? "Waiting for the research before it to finish" : run.detail}</p>
          <ul className="research-events">
            {run.events.slice(-6).map((e, i) => (
              <li key={i}>{e.message}</li>
            ))}
          </ul>
          <button className="btn small" onClick={() => api.cancelResearch(run.id).then(load)}>
            Cancel
          </button>
        </div>
      ) : (
        <iframe className="research-report" title={run.question} src={`/api/research/${run.id}/report`} sandbox="allow-popups allow-popups-to-escape-sandbox" />
      )}
      {run.status === "done" && (
        <div className="research-follow">
          {run.suggestions.length > 0 && (
            <div className="day-chips">
              {run.suggestions.map((q) => (
                <button key={q} disabled={running} onClick={() => ask(q)}>
                  {q}
                </button>
              ))}
            </div>
          )}
          <form
            className="memory-add"
            onSubmit={(e) => {
              e.preventDefault();
              if (followUp.trim()) void ask(followUp.trim());
            }}
          >
            <input className="text-input" value={followUp} onChange={(e) => setFollowUp(e.target.value)} placeholder="Ask a follow-up (it starts from what this research found)" disabled={running} />
            <button className="btn small primary" type="submit" disabled={!followUp.trim() || running}>
              Ask
            </button>
          </form>
        </div>
      )}
    </div>
  );
}
