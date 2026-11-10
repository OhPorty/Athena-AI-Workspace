import { Fragment, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { PermissionMode, ThinkingLevel } from "@athena/core";
import type { PendingQuestion, ServerMessage, SessionDetail, SessionSummary } from "@athena/server";
import { api, ApiError, connect, type Folder, type Me } from "./api.ts";
import { Composer, MODES, MODE_LABEL, Question, Thread, type Attachment, type ComposerSettings } from "./Chat.tsx";
import { Menu } from "./Menu.tsx";
import { fromHistory, reduce, type LiveState } from "./chat.ts";
import { AthenaMark, ChatsIcon, LogoutIcon, MenuIcon, MoonIcon, PanelIcon, PlusIcon, SunIcon, SystemIcon, UndoIcon } from "./icons.tsx";

type Theme = "system" | "light" | "dark";

function readTheme(): Theme {
  try {
    return (localStorage.getItem("athena-theme") as Theme) || "system";
  } catch {
    return "system";
  }
}
export function applyTheme(t: Theme) {
  if (t === "system") document.documentElement.removeAttribute("data-theme");
  else document.documentElement.setAttribute("data-theme", t);
  try {
    localStorage.setItem("athena-theme", t);
  } catch {
    /* private window */
  }
}

const sessionFromPath = () => location.pathname.match(/^\/s\/([\w-]+)/)?.[1];
const base = (p: string) => p.split("/").filter(Boolean).at(-1) ?? p;
const modelName = (m: string) => m.replace(/^[^:]+:/, "").replace(/^hf\.co\/[^/]+\//, "");

/** A stable color per workspace, so its conversations are easy to spot. */
const HUES = ["#2bb3a8", "#d9a62e", "#e0735a", "#5b8def", "#9b7be0", "#4cbf7f", "#d9628f"];
function hueFor(s: string): string {
  let h = 0;
  for (const c of s) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return HUES[h % HUES.length]!;
}
function initials(s: string): string {
  const words = base(s).replace(/[-_.]+/g, " ").trim().split(/\s+/);
  return ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? "")).toUpperCase();
}
function ago(t: number): string {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export function Workspace({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [models, setModels] = useState<{ defaultModel?: string; models?: string[] }>({});
  const [current, setCurrent] = useState<string | undefined>(sessionFromPath());
  const [creating, setCreating] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  // On wide screens the details card sits beside the conversation; on narrow ones it's a drawer, closed until asked for.
  const wide = "(min-width: 1241px)";
  const [detailsOpen, setDetailsOpen] = useState(() => matchMedia(wide).matches);
  useEffect(() => {
    const mq = matchMedia(wide);
    const onChange = () => setDetailsOpen(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [theme, setTheme] = useState<Theme>(readTheme());

  const refresh = useCallback(() => api.sessions().then((r) => setSessions(r.sessions)).catch(() => undefined), []);
  useEffect(() => {
    void refresh();
    api.models().then(setModels).catch(() => undefined);
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh]);
  useEffect(() => {
    const onPop = () => setCurrent(sessionFromPath());
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  const go = (id: string | undefined) => {
    history.pushState(null, "", id ? `/s/${id}` : "/");
    setCurrent(id);
    setListOpen(false);
  };
  const cycleTheme = () => {
    const next: Theme = theme === "system" ? "light" : theme === "light" ? "dark" : "system";
    setTheme(next);
    applyTheme(next);
  };
  const working = sessions.filter((s) => s.busy).length;
  const workspaces = useMemo(() => new Set(sessions.map((s) => s.workspace)).size, [sessions]);

  return (
    <div className="app">
      <nav className="rail" aria-label="Main">
        <span className="rail-logo" title="Athena">
          <AthenaMark />
        </span>
        <button className="rail-btn active" aria-label="Conversations" title="Conversations" onClick={() => setListOpen(!listOpen)}>
          <ChatsIcon />
          {working > 0 && <span className="rail-badge">{working}</span>}
        </button>
        <button className="rail-btn" aria-label="New conversation" title="New conversation" onClick={() => setCreating(true)}>
          <PlusIcon />
        </button>
        <button className="rail-btn" aria-label="Details" title="Details" onClick={() => setDetailsOpen(!detailsOpen)}>
          <PanelIcon />
        </button>
        <span className="rail-spacer" />
        <button className="rail-btn" onClick={cycleTheme} aria-label={`Theme: ${theme}`} title={`Theme: ${theme}`}>
          {theme === "light" ? <SunIcon /> : theme === "dark" ? <MoonIcon /> : <SystemIcon />}
        </button>
        {me.via === "cookie" && (
          <button className="rail-btn" onClick={onLogout} aria-label="Log out" title={`Log out ${me.account.username}`}>
            <LogoutIcon />
          </button>
        )}
        <span className="rail-user" title={me.account.username}>
          {me.account.username.slice(0, 1).toUpperCase()}
        </span>
      </nav>

      <div className="stage">
        <header className="appbar">
          <button className="icon-btn only-narrow" onClick={() => setListOpen(true)} aria-label="Conversations">
            <MenuIcon />
          </button>
          <h1>Athena</h1>
          <dl className="stats">
            <div>
              <dt>Conversations</dt>
              <dd>{sessions.length}</dd>
            </div>
            <div>
              <dt>Working</dt>
              <dd className={working ? "live" : ""}>{working}</dd>
            </div>
            <div className="wide-only">
              <dt>Workspaces</dt>
              <dd>{workspaces}</dd>
            </div>
            {models.defaultModel && (
              <div className="wide-only">
                <dt>Model</dt>
                <dd className="small">{modelName(models.defaultModel)}</dd>
              </div>
            )}
          </dl>
        </header>

        <div className={`cards ${detailsOpen && current ? "" : "no-details"}`}>
          {listOpen && <div className="scrim" onClick={() => setListOpen(false)} />}
          <aside className={`card list ${listOpen ? "open" : ""}`} aria-label="Conversations">
            <div className="card-head">
              <h2>Conversations</h2>
              <button className="btn small primary" onClick={() => setCreating(true)}>
                <PlusIcon /> New
              </button>
            </div>
            <nav className="session-list">
              {sessions.length === 0 && <p className="muted pad">Nothing yet. Start a conversation in one of your project folders.</p>}
              {sessions.map((s) => (
                <button key={s.id} className={`session ${s.id === current ? "active" : ""}`} onClick={() => go(s.id)}>
                  <span className="session-avatar" style={{ background: hueFor(s.workspace) }}>
                    {initials(s.workspace)}
                  </span>
                  <span className="session-text">
                    <span className="session-title">{s.title || "New conversation"}</span>
                    <span className="session-sub">
                      {base(s.workspace)} · {ago(s.lastActive)}
                    </span>
                  </span>
                  {s.busy && <span className="dot" aria-label="working" />}
                </button>
              ))}
            </nav>
          </aside>

          {current ? (
            <Session key={current} id={current} models={models.models ?? []} detailsOpen={detailsOpen} onCloseDetails={() => setDetailsOpen(false)} onChanged={refresh} />
          ) : (
            <main className="card chat">
              <div className="empty">
                <div className="welcome">
                  <span className="hero-mark">
                    <AthenaMark />
                  </span>
                  <h2>Good to see you, {me.account.username}</h2>
                  <p>Pick a project folder and Athena will get to work in it: building, fixing and explaining.</p>
                  <button className="btn primary" onClick={() => setCreating(true)}>
                    Start a conversation
                  </button>
                </div>
              </div>
            </main>
          )}
        </div>
      </div>

      {creating && (
        <NewSession
          recent={[...new Set(sessions.map((s) => s.workspace))].slice(0, 8)}
          onClose={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            void refresh();
            go(s.id);
          }}
        />
      )}
    </div>
  );
}

function Session({ id, models, detailsOpen, onCloseDetails, onChanged }: { id: string; models: string[]; detailsOpen: boolean; onCloseDetails: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<SessionDetail>();
  const [settings, setSettings] = useState<ComposerSettings>();
  const [pendingSettings, setPendingSettings] = useState(false);
  const [error, setError] = useState("");
  const [state, dispatch] = useReducer(reduce, { blocks: [], busy: false, contextUsed: 0, plan: [] } as LiveState);
  const [mode, setMode] = useState<PermissionMode>("ask");
  const [question, setQuestion] = useState<PendingQuestion>();
  const [online, setOnline] = useState(true);
  const [started, setStarted] = useState(0);
  const [, tick] = useState(0);
  const stream = useRef<ReturnType<typeof connect> | undefined>(undefined);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    let alive = true;
    api
      .session(id)
      .then((d) => {
        if (!alive) return;
        setDetail(d);
        setSettings({ model: d.model, thinking: d.thinking, contextWindow: d.contextWindow, maxContextWindow: d.maxContextWindow, supportsThinking: d.supportsThinking, supportsVision: d.supportsVision });
        setPendingSettings(!!d.pendingSettings);
        setMode(d.mode);
        setQuestion(d.pending[0]);
        dispatch({ type: "reset", blocks: fromHistory(d.messages), busy: d.busy });
      })
      .catch((e: ApiError) => setError(e.message));
    const onMessage = (m: ServerMessage) => {
      switch (m.type) {
        case "hello":
          setMode(m.session.mode);
          setQuestion(m.pending[0]);
          break;
        case "turn_start":
          dispatch({ type: "turn_start" });
          setStarted(Date.now());
          setDetail((d) => (d && !d.title ? { ...d, title: m.text.slice(0, 80) } : d));
          onChanged();
          break;
        case "event":
          dispatch({ type: "event", event: m.event });
          if (m.event.type === "turn_end") onChanged();
          break;
        case "question":
          setQuestion(m.question);
          break;
        case "question_closed":
          setQuestion((q) => (q?.id === m.id ? undefined : q));
          break;
        case "mode":
          setMode(m.mode);
          break;
        case "settings":
          setSettings({ ...m.settings });
          setPendingSettings(!!m.pending);
          setDetail((d) => (d ? { ...d, model: m.settings.model, tier: m.settings.tier, tierWhy: m.settings.tierWhy, contextWindow: m.settings.contextWindow } : d));
          break;
        case "plan":
          dispatch({ type: "plan", steps: m.steps });
          break;
        case "subagent":
          dispatch({ type: "helper", description: m.description, kind: m.kind, event: m.event });
          break;
        case "error":
          dispatch({ type: "note", text: m.message, tone: "error" });
          break;
      }
    };
    stream.current = connect(id, onMessage, setOnline);
    return () => {
      alive = false;
      stream.current?.close();
    };
  }, [id, onChanged]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [state.blocks, question]);
  useEffect(() => {
    if (!state.busy) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [state.busy]);

  const send = (text: string, images: Attachment[] = []) => {
    stick.current = true;
    dispatch({ type: "user", text, images: images.map((a) => ({ src: a.preview, name: a.name })) });
    stream.current?.send({ type: "prompt", text, ...(images.length ? { images: images.map(({ preview: _p, ...im }) => im) } : {}) });
  };
  const changeMode = (m: PermissionMode) => {
    setMode(m);
    api.setMode(id, m).catch((e: ApiError) => dispatch({ type: "note", text: `Couldn't change the mode: ${e.message}`, tone: "error" }));
  };
  const changeSettings = (update: { model?: string; thinking?: ThinkingLevel | null; contextWindow?: number }) => {
    api.setSettings(id, update).catch((e: ApiError) => dispatch({ type: "note", text: `Couldn't change that: ${e.message}`, tone: "error" }));
  };
  const undo = async () => {
    try {
      const r = await api.undo(id);
      dispatch({
        type: "note",
        text: r.undone ? `Undid the changes from request ${r.turn}${r.restored?.length ? ` · restored ${r.restored.join(", ")}` : ""}${r.removed?.length ? ` · removed ${r.removed.join(", ")}` : ""}` : "Nothing to undo.",
        tone: "dim",
      });
    } catch (e) {
      dispatch({ type: "note", text: `Undo failed: ${(e as Error).message}`, tone: "error" });
    }
  };

  if (error) {
    return (
      <main className="card chat">
        <div className="empty">
          <div className="welcome">
            <h2>Can't open this conversation</h2>
            <p>{error}</p>
          </div>
        </div>
      </main>
    );
  }
  const pct = detail?.contextWindow ? Math.min(100, Math.round((state.contextUsed / detail.contextWindow) * 100)) : 0;
  const elapsed = Math.floor((Date.now() - (started || Date.now())) / 1000);

  return (
    <>
      <main className="card chat">
        <div className="card-head chat-head">
          {detail && (
            <span className="session-avatar" style={{ background: hueFor(detail.workspace) }}>
              {initials(detail.workspace)}
            </span>
          )}
          <div className="chat-title">
            <h2>{detail?.title || "New conversation"}</h2>
            <span className="session-sub">
              {detail ? base(detail.workspace) : ""}
              {state.busy ? ` · working ${elapsed}s` : ""}
              {!online ? " · reconnecting…" : ""}
            </span>
          </div>
          <span className="pill" title={`${detail?.model ?? ""} · ${pct}% of the context window used`}>
            <span className="ring" style={{ ["--pct" as string]: `${pct}` }} />
            {pct}%
          </span>
        </div>

        <div
          className="conversation"
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget;
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          }}
        >
          {state.blocks.length === 0 && !state.busy ? (
            <div className="empty">
              <div className="welcome">
                <span className="hero-mark">
                  <AthenaMark />
                </span>
                <h2>What are we working on?</h2>
                <p>Athena can read and change files in {detail ? <strong>{base(detail.workspace)}</strong> : "this folder"}, run commands and check its work.</p>
              </div>
            </div>
          ) : (
            <Thread blocks={state.blocks} sessionId={id} />
          )}
        </div>

        <div className="composer-wrap">
          {question && (
            <Question
              q={question}
              onAnswer={(allow) => stream.current?.send({ type: "answer", id: question.id, allow })}
              onPlan={(approved, feedback) => stream.current?.send({ type: "plan_answer", id: question.id, approved, feedback })}
            />
          )}
          <Composer
            busy={state.busy}
            mode={mode}
            onSend={send}
            onStop={() => stream.current?.send({ type: "stop" })}
            onMode={changeMode}
            settings={settings}
            models={models}
            onSettings={changeSettings}
            pending={pendingSettings}
            disabled={!detail}
            autoFocus
          />
        </div>
      </main>

      {detailsOpen && (
        <>
          <div className="scrim narrow-only" onClick={onCloseDetails} />
          <aside className="card details" aria-label="Details">
            {detail && (
              <section className="section">
                <h3>Session</h3>
                <dl>
                  <dt>Model</dt>
                  <dd>{modelName(detail.model)}</dd>
                  <dt>Size</dt>
                  <dd>
                    {detail.tier} <span className="muted">· {detail.tierWhy}</span>
                  </dd>
                  <dt>Folder</dt>
                  <dd className="folder-path" title={detail.workspace}>
                    {detail.workspace}
                  </dd>
                  <dt>Mode</dt>
                  <dd>{MODE_LABEL[mode]}</dd>
                  <dt>Context</dt>
                  <dd>
                    {pct}% of {Math.round(detail.contextWindow / 1024)}k
                    <div className="meter">
                      <div style={{ width: `${pct}%` }} />
                    </div>
                  </dd>
                </dl>
              </section>
            )}
            {state.plan.length > 0 && (
              <section className="section">
                <h3>Plan</h3>
                <ul className="steps">
                  {state.plan.map((s, i) => (
                    <li key={i} className={s.status}>
                      <span className="check">{s.status === "done" ? "✓" : s.status === "in_progress" ? "▸" : "○"}</span>
                      <span className={s.status === "done" ? "done" : ""}>{s.text}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
            {state.helper && (
              <section className="section">
                <h3>Helper</h3>
                <div className="helper">
                  <strong>{state.helper.description}</strong>
                  <div className="muted">
                    {state.helper.kind === "explore" ? "Looking around" : "Working"} · {state.helper.calls} steps{state.helper.current ? ` · ${state.helper.current}` : ""}
                  </div>
                </div>
              </section>
            )}
            <section className="section">
              <h3>Actions</h3>
              <button className="btn" onClick={undo} disabled={state.busy}>
                <UndoIcon /> Undo last changes
              </button>
            </section>
            {detail?.mcp.length ? (
              <section className="section">
                <h3>Connected tools</h3>
                <dl>
                  {detail.mcp.map((m) => (
                    <Fragment key={m.name}>
                      <dt>{m.name}</dt>
                      <dd>{m.ok ? `${m.tools} tools` : `not connected: ${m.error}`}</dd>
                    </Fragment>
                  ))}
                </dl>
              </section>
            ) : null}
          </aside>
        </>
      )}
    </>
  );
}

function NewSession({ recent, onClose, onCreated }: { recent: string[]; onClose: () => void; onCreated: (s: SessionDetail) => void }) {
  const [folder, setFolder] = useState<Folder>();
  const [workspace, setWorkspace] = useState(recent[0] ?? "");
  const [models, setModels] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [mode, setMode] = useState<PermissionMode>("ask");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const browse = (p?: string) =>
    api
      .folders(p)
      .then((f) => {
        setFolder(f);
        setWorkspace(f.path);
      })
      .catch((e: ApiError) => setError(e.message));

  useEffect(() => {
    api
      .models()
      .then((m) => {
        setModels(m.models);
        setModel(m.defaultModel ?? m.models[0] ?? "");
      })
      .catch(() => undefined);
    if (!recent.length) void browse();
  }, []);

  const create = async () => {
    setBusy(true);
    setError("");
    try {
      onCreated(await api.open({ workspace, model: model || undefined, mode }));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" role="dialog" aria-label="New conversation" onClick={(e) => e.stopPropagation()}>
        <h2>New conversation</h2>
        {recent.length > 0 && (
          <div className="field">
            <span className="label">Recent folders</span>
            <div className="recent">
              {recent.map((r) => (
                <button key={r} className={r === workspace ? "on" : ""} onClick={() => (setWorkspace(r), setFolder(undefined))} title={r}>
                  <span className="session-avatar tiny" style={{ background: hueFor(r) }}>
                    {initials(r)}
                  </span>
                  {base(r)}
                </button>
              ))}
              <button onClick={() => browse(workspace || undefined)}>Browse…</button>
            </div>
          </div>
        )}
        <div className="field">
          <span className="label">Folder</span>
          <div className="folder-path">{workspace || "Choose a folder"}</div>
        </div>
        {folder && (
          <div className="folder-list">
            {folder.parent && <button onClick={() => browse(folder.parent!)}>↑ Up</button>}
            {folder.dirs.map((d) => (
              <button key={d.path} onClick={() => browse(d.path)}>
                {d.name}
              </button>
            ))}
            {folder.dirs.length === 0 && <div className="muted pad">No folders inside.</div>}
          </div>
        )}
        <div className="field">
          <span className="label">Model</span>
          <Menu
            id="new-model"
            label="Model"
            className="field-menu"
            value={model}
            onChange={setModel}
            options={models.map((m) => ({ value: m, label: modelName(m), hint: m.split(":")[0] }))}
            trigger={<span className="field-value">{model ? modelName(model) : "Choose a model"}</span>}
          />
        </div>
        <div className="field">
          <span className="label">Permission mode</span>
          <Menu
            id="new-mode"
            label="Permission mode"
            className="field-menu"
            value={mode}
            onChange={setMode}
            options={MODES.map((m) => ({ value: m, label: MODE_LABEL[m] }))}
            trigger={<span className="field-value">{MODE_LABEL[mode]}</span>}
          />
        </div>
        {error && <p className="note error">{error}</p>}
        <div className="actions">
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={create} disabled={!workspace || busy}>
            {busy ? "Starting…" : "Start"}
          </button>
        </div>
      </div>
    </div>
  );
}
