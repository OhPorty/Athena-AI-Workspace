import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { AgentEvent, PermissionMode, SessionControl, ThinkingLevel } from "@athena/core";
import type { PendingQuestion, ServerMessage, SessionDetail, SessionSummary } from "@athena/server";
import { api, ApiError, connect, type Me } from "./api.ts";
import { FolderField } from "./FolderField.tsx";
import { ago, base, hueFor, initials, modelName } from "./util.ts";
import { Composer, MODES, MODE_LABEL, PagePanel, Question, Thread, type Attachment, type ComposerSettings } from "./Chat.tsx";
import { Menu } from "./Menu.tsx";
import { fromHistory, reduce, type LiveState } from "./chat.ts";
import { Monitor } from "./Monitor.tsx";
import { idleRun } from "./run.ts";
import { MemoryPage } from "./MemoryPage.tsx";
import { Tasks } from "./Tasks.tsx";
import { AthenaMark, ChatsIcon, ClockIcon, MemoryIcon, MoreIcon, NotesIcon, ResearchIcon, SettingsIcon, LogoutIcon, MenuIcon, MoonIcon, PanelIcon, PlusIcon, SunIcon, SystemIcon, UndoIcon } from "./icons.tsx";
import { RefreshModels, RefreshModelsContext } from "./models.tsx";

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
type Page = "tasks" | "memory" | "notes" | "research" | "settings";
const pageFromPath = (): Page | undefined =>
  location.pathname === "/tasks"
    ? "tasks"
    : location.pathname === "/memory"
      ? "memory"
      : location.pathname.startsWith("/notes")
        ? "notes"
        : location.pathname.startsWith("/research")
          ? "research"
          : location.pathname.startsWith("/settings")
            ? "settings"
            : undefined;
// The notes editor is big; it loads when the Notes page opens.
const NotesPage = lazy(() => fresh(() => import("./NotesPage.tsx")));
const ResearchPage = lazy(() => fresh(() => import("./ResearchPage.tsx")));
const SettingsPage = lazy(() => fresh(() => import("./SettingsPage.tsx")));

/**
 * A page's code is named after its build. After Athena is updated, a tab opened before asks for names that are gone:
 * reload once to get the new build (a second failure in a row is a real error, shown as one).
 */
function fresh<T>(load: () => Promise<T>): Promise<T> {
  return load().then(
    (m) => {
      try {
        sessionStorage.removeItem("athena-reloaded");
      } catch {
        /* storage blocked: nothing to clear */
      }
      return m;
    },
    (err) => {
      let reloaded = false;
      try {
        reloaded = sessionStorage.getItem("athena-reloaded") === "1";
        if (!reloaded) sessionStorage.setItem("athena-reloaded", "1");
      } catch {
        reloaded = true; // can't remember a reload, so don't risk a loop
      }
      if (reloaded) throw err;
      location.reload();
      return new Promise<T>(() => undefined); // the page is going away
    },
  );
}
export function Workspace({ me, onLogout }: { me: Me; onLogout: () => void }) {
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [models, setModels] = useState<{ defaultModel?: string; models?: string[]; embedModels?: string[]; thinkingLevels?: Record<string, string[]> }>({});
  const [current, setCurrent] = useState<string | undefined>(sessionFromPath());
  const [page, setPage] = useState<Page | undefined>(pageFromPath());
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
  const [moreOpen, setMoreOpen] = useState(false);

  const fetchModels = useCallback(() => api.models().then((m) => (setModels(m), m.models.length)), []);
  const loadModels = useCallback(() => void fetchModels().catch(() => undefined), [fetchModels]);
  const refresh = useCallback(() => api.sessions().then((r) => setSessions(r.sessions)).catch(() => undefined), []);
  useEffect(() => {
    void refresh();
    loadModels();
    const t = setInterval(refresh, 15_000);
    return () => clearInterval(t);
  }, [refresh, loadModels]);
  useEffect(() => {
    const onPop = () => {
      setCurrent(sessionFromPath());
      setPage(pageFromPath());
    };
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  const go = (id: string | undefined) => {
    history.pushState(null, "", id ? `/s/${id}` : "/");
    setCurrent(id);
    setPage(undefined);
    setListOpen(false);
  };
  const goPage = (p: Page) => {
    history.pushState(null, "", `/${p}`);
    setCurrent(undefined);
    setPage(p);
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
    <RefreshModelsContext.Provider value={fetchModels}>
    <div className="app">
      <nav className="rail" aria-label="Main">
        <span className="rail-logo" title="Athena">
          <AthenaMark />
        </span>
        <button className="rail-btn" aria-label="New conversation" title="New conversation" onClick={() => setCreating(true)}>
          <PlusIcon />
        </button>
        <button className={`rail-btn ${page ? "" : "active"}`} aria-label="Conversations" title="Conversations" onClick={() => (page ? go(undefined) : setListOpen(!listOpen))}>
          <ChatsIcon />
          {working > 0 && <span className="rail-badge">{working}</span>}
        </button>
        <button className={`rail-btn ${page === "tasks" ? "active" : ""}`} aria-label="Scheduled tasks" title="Scheduled tasks" onClick={() => goPage("tasks")}>
          <ClockIcon />
        </button>
        <button className={`rail-btn ${page === "research" ? "active" : ""}`} aria-label="Research" title="Research" onClick={() => goPage("research")}>
          <ResearchIcon />
        </button>
        <button className={`rail-btn ${page === "notes" ? "active" : ""}`} aria-label="Notes" title="Notes" onClick={() => goPage("notes")}>
          <NotesIcon />
        </button>
        <button className={`rail-btn ${page === "memory" ? "active" : ""}`} aria-label="Memory" title="Memory" onClick={() => goPage("memory")}>
          <MemoryIcon />
        </button>
        <span className="rail-spacer" />
        <button className={`rail-btn ${page === "settings" ? "active" : ""}`} aria-label="Settings" title="Settings" onClick={() => goPage("settings")}>
          <SettingsIcon />
        </button>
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
          {/* Details belong to a conversation, so the button only shows when one is open. */}
          {current && !page && (
            <button className={`icon-btn details-btn ${detailsOpen ? "on" : ""}`} onClick={() => setDetailsOpen(!detailsOpen)} aria-label="Details" aria-pressed={detailsOpen} title="Details">
              <PanelIcon />
            </button>
          )}
        </header>

        <div className={`cards ${detailsOpen && current ? "" : "no-details"} ${page === "notes" || page === "research" || page === "settings" ? "notes-mode" : ""}`}>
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
                      {s.control === "remote" && <span className="control-badge remote">Remote control</span>}
                      {s.control === "terminal" && <span className="control-badge">In a terminal</span>}
                      {base(s.workspace)} · {ago(s.lastActive)}
                    </span>
                  </span>
                  {s.busy && <span className="dot" aria-label="working" />}
                </button>
              ))}
            </nav>
          </aside>

          {page === "tasks" ? (
            <Tasks recent={[...new Set(sessions.map((s) => s.workspace))].slice(0, 8)} models={models.models ?? []} onOpen={go} />
          ) : page === "settings" ? (
            <Suspense fallback={<main className="card chat" />}>
              <SettingsPage models={models.models ?? []} embedModels={models.embedModels ?? []} thinkingLevels={models.thinkingLevels ?? {}} onModelsChanged={loadModels} />
            </Suspense>
          ) : page === "research" ? (
            <Suspense fallback={<main className="card chat" />}>
              <ResearchPage models={models.models ?? []} defaultModel={models.defaultModel} />
            </Suspense>
          ) : page === "notes" ? (
            <Suspense fallback={<main className="card chat" />}>
              <NotesPage />
            </Suspense>
          ) : page === "memory" ? (
            <MemoryPage recent={[...new Set(sessions.map((s) => s.workspace))].slice(0, 12)} />
          ) : current ? (
            <Session key={current} id={current} models={models.models ?? []} detailsOpen={detailsOpen} onCloseDetails={() => setDetailsOpen(false)} onChanged={refresh} onDeleted={() => (go(undefined), refresh())} remoteOrigin={me.publicOrigin} />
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

      {/* Phones: the rail becomes a tab bar along the bottom. */}
      {moreOpen && <div className="scrim tabbar-scrim" onClick={() => setMoreOpen(false)} />}
      {moreOpen && (
        <div className="more-sheet" role="menu" aria-label="More">
          <button role="menuitem" onClick={() => (setMoreOpen(false), goPage("memory"))}>
            <MemoryIcon />
            <span>Memory</span>
          </button>
          <button role="menuitem" onClick={() => (setMoreOpen(false), goPage("settings"))}>
            <SettingsIcon />
            <span>Settings</span>
          </button>
          <button role="menuitem" onClick={cycleTheme}>
            {theme === "light" ? <SunIcon /> : theme === "dark" ? <MoonIcon /> : <SystemIcon />}
            <span>Theme</span>
            <span className="more-value">{theme === "system" ? "Follows the device" : theme === "light" ? "Light" : "Dark"}</span>
          </button>
          {me.via === "cookie" && (
            <button role="menuitem" onClick={onLogout}>
              <LogoutIcon />
              <span>Log out</span>
              <span className="more-value">{me.account.username}</span>
            </button>
          )}
        </div>
      )}
      <nav className="tabbar" aria-label="Pages">
        {(
          [
            [undefined, "Chats", <ChatsIcon key="i" />],
            ["tasks", "Tasks", <ClockIcon key="i" />],
            ["research", "Research", <ResearchIcon key="i" />],
            ["notes", "Notes", <NotesIcon key="i" />],
          ] as [Page | undefined, string, React.ReactNode][]
        ).map(([p, label, icon]) => (
          <button
            key={label}
            className={page === p && !moreOpen ? "on" : ""}
            onClick={() => {
              setMoreOpen(false);
              if (p) goPage(p);
              else if (page) go(undefined);
              else setListOpen(!listOpen);
            }}
          >
            {icon}
            <span>{label}</span>
            {!p && working > 0 && <i className="tab-badge">{working}</i>}
          </button>
        ))}
        <button className={moreOpen || page === "memory" || page === "settings" ? "on" : ""} onClick={() => setMoreOpen(!moreOpen)} aria-expanded={moreOpen}>
          <MoreIcon />
          <span>More</span>
        </button>
      </nav>

      {creating && (
        <NewSession
          recent={[...new Set(sessions.map((s) => s.workspace))].slice(0, 8)}
          models={models.models ?? []}
          defaultModel={models.defaultModel}
          onClose={() => setCreating(false)}
          onCreated={(s) => {
            setCreating(false);
            void refresh();
            go(s.id);
          }}
        />
      )}
    </div>
    </RefreshModelsContext.Provider>
  );
}

function Session({ id, models, detailsOpen, onCloseDetails, onChanged, onDeleted, remoteOrigin }: { id: string; models: string[]; detailsOpen: boolean; onCloseDetails: () => void; onChanged: () => void; onDeleted: () => void; remoteOrigin?: string }) {
  const [detail, setDetail] = useState<SessionDetail>();
  const [settings, setSettings] = useState<ComposerSettings>();
  const [pendingSettings, setPendingSettings] = useState(false);
  const [error, setError] = useState("");
  const [state, dispatch] = useReducer(reduce, { blocks: [], busy: false, contextUsed: 0, plan: [] } as LiveState);
  const [mode, setMode] = useState<PermissionMode>("ask");
  const [control, setControl] = useState<SessionControl>("web");
  const [question, setQuestion] = useState<PendingQuestion>();
  const [page, setPage] = useState<{ url: string; title: string }>();
  const [online, setOnline] = useState(true);
  const [started, setStarted] = useState(0);
  const [, tick] = useState(0);
  const stream = useRef<ReturnType<typeof connect> | undefined>(undefined);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  // The page's picture of the conversation is the saved history plus, for a reply in progress, what it has shown
  // so far (it comes with the stream's hello). Until both are here, live updates wait in line, so none is lost or doubled.
  const history = useRef<SessionDetail["messages"] | undefined>(undefined);
  const greeting = useRef<Extract<ServerMessage, { type: "hello" }> | undefined>(undefined);
  const waiting = useRef<ServerMessage[] | null>([]);

  useEffect(() => {
    let alive = true;
    history.current = undefined;
    greeting.current = undefined;
    waiting.current = [];
    const load = () =>
      api
        .session(id)
        .then((d) => {
          if (!alive) return;
          setDetail(d);
          setSettings({ model: d.model, thinking: d.thinking, contextWindow: d.contextWindow, maxContextWindow: d.maxContextWindow, supportsThinking: d.supportsThinking, thinkingLevels: d.thinkingLevels, supportsVision: d.supportsVision });
          setPendingSettings(!!d.pendingSettings);
          setMode(d.mode);
          setControl(d.control);
          setQuestion(d.pending[0]);
          history.current = d.messages;
          build();
        })
        .catch((e: ApiError) => setError(e.message));
    const build = () => {
      const hello = greeting.current;
      const messages = history.current;
      if (!hello || !messages || waiting.current === null) return;
      const r = hello.running;
      let s: LiveState = { blocks: fromHistory(r ? messages.slice(0, r.fromMessage) : messages), busy: false, contextUsed: 0, plan: [] };
      if (r) {
        s = reduce(s, { type: "turn_start", text: r.text, images: r.images });
        s = reduce(s, { type: "events", events: r.events });
        // Replayed all at once, the events carry no times: the turn's start is the server's, and speed is measured afresh.
        if (s.run) s = { ...s, run: { ...s.run, turnAt: r.startedAt, at: Date.now(), chars: 0, firstAt: undefined } };
        setStarted(r.startedAt);
      }
      dispatch({ type: "reset", blocks: s.blocks, busy: !!r, plan: s.plan, run: s.run });
      const queued = waiting.current;
      waiting.current = null;
      for (const m of queued) handle(m);
    };
    const onMessage = (m: ServerMessage) => {
      if (m.type === "hello") {
        greeting.current = m;
        setMode(m.session.mode);
        setControl(m.session.control);
        setQuestion(m.pending[0]);
        // Reconnected after a drop: catch up from scratch rather than miss what happened meanwhile.
        if (waiting.current === null) {
          waiting.current = [];
          history.current = undefined;
          load();
        } else build();
        return;
      }
      if (waiting.current !== null) waiting.current.push(m);
      else handle(m);
    };
    // Streamed text and thinking come many times a second: the page takes what arrived once a frame. Anything else
    // takes what is waiting first, so the order stays as it was.
    let deltas: AgentEvent[] = [];
    let frame = 0;
    const flush = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (!deltas.length) return;
      const events = deltas;
      deltas = [];
      dispatch({ type: "events", events });
    };
    const handle = (m: ServerMessage) => {
      if (m.type === "event" && (m.event.type === "text" || m.event.type === "thinking")) {
        deltas.push(m.event);
        if (!frame) frame = requestAnimationFrame(flush);
        return;
      }
      flush();
      switch (m.type) {
        case "turn_start":
          dispatch({ type: "turn_start", text: m.text, images: m.images });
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
        case "control":
          setControl(m.control);
          onChanged();
          break;
        case "deleted":
          onDeleted();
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
        case "tool_progress":
          dispatch({ type: "progress", id: m.id, text: m.text });
          break;
        case "error":
          dispatch({ type: "note", text: m.message, tone: "error" });
          break;
      }
    };
    stream.current = connect(id, onMessage, setOnline);
    load();
    return () => {
      alive = false;
      if (frame) cancelAnimationFrame(frame);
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

  const canDrive = control === "web" || control === "remote";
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
  const remove = async () => {
    const running = state.busy ? " Its running turn will be stopped." : "";
    const remote = control === "remote" ? " The computer connected with athena-connect will lose access to its folder." : "";
    if (!confirm(`Delete this conversation for good? Its messages and summaries are removed and can't be brought back. Files in the folder stay as they are.${running}${remote}`)) return;
    try {
      await api.deleteSession(id);
      onDeleted();
    } catch (e) {
      dispatch({ type: "note", text: `Couldn't delete it: ${(e as Error).message}`, tone: "error" });
    }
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
            <Thread key={id} blocks={state.blocks} sessionId={id} onOpenPage={setPage} />
          )}
        </div>

        <div className="composer-wrap">
          {canDrive && question && (
            <Question
              q={question}
              onAnswer={(allow) => stream.current?.send({ type: "answer", id: question.id, allow })}
              onPlan={(approved, feedback) => stream.current?.send({ type: "plan_answer", id: question.id, approved, feedback })}
            />
          )}
          {!canDrive && (
            <div className={`watch-note ${control}`}>
              {control === "ended" ? (
                <>
                  <strong>Remote control ended</strong> when its terminal closed. Continue it there with <code>athena -c</code> in {detail ? base(detail.workspace) : "its folder"}.
                </>
              ) : (
                <>
                  <strong>Running in a terminal.</strong> You can watch it here. To drive it from here too, start it with <code>athena rc</code> or type <code>/rc</code> in that terminal.
                </>
              )}
            </div>
          )}
          {canDrive && <Composer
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
          />}
        </div>
      </main>

      {page && <PagePanel page={page} onClose={() => setPage(undefined)} />}

      {detailsOpen && (
        <>
          <div className="scrim narrow-only" onClick={onCloseDetails} />
          <aside className="card details" aria-label="Details">
            <Monitor id={id} run={state.run ?? idleRun()} busy={state.busy} helper={state.helper} contextWindow={detail?.contextWindow} />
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
              <button className="btn danger-outline" onClick={remove}>
                Delete conversation
              </button>
              {remoteOrigin && <RemoteLink url={`${remoteOrigin.replace(/\/$/, "")}/s/${id}`} />}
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

function NewSession({ recent, models, defaultModel, onClose, onCreated }: { recent: string[]; models: string[]; defaultModel?: string; onClose: () => void; onCreated: (s: SessionDetail) => void }) {
  const [workspace, setWorkspace] = useState(recent[0] ?? "");
  const [chosen, setModel] = useState("");
  const model = chosen || defaultModel || models[0] || "";
  const [mode, setMode] = useState<PermissionMode>("ask");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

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
        <FolderField recent={recent} value={workspace} onChange={setWorkspace} onError={setError} />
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
            footer={() => <RefreshModels />}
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

/** This conversation's address on other devices, with a QR code for a phone, shown when asked for. */
function RemoteLink({ url }: { url: string }) {
  const [qr, setQr] = useState("");
  const [copied, setCopied] = useState(false);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    void import("qrcode").then((q) => q.default.toString(url, { type: "svg", margin: 1 })).then(setQr, () => undefined);
  }, [url, open]);
  if (!open)
    return (
      <button className="btn" onClick={() => setOpen(true)}>
        Open on another device
      </button>
    );
  return (
    <div className="remote-link">
      {qr && <div className="qr small-qr" dangerouslySetInnerHTML={{ __html: qr }} />}
      <code className="secret">{url}</code>
      <button
        className="btn small"
        onClick={() =>
          navigator.clipboard?.writeText(url).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          })
        }
      >
        {copied ? "Copied" : "Copy link"}
      </button>
    </div>
  );
}
