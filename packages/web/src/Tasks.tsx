// Scheduled tasks: what runs on its own, when, what it may do, and how it went.

import { useCallback, useEffect, useState } from "react";
import type { Schedule } from "@athena/core";
import type { TaskInput, TaskPowers, TaskView } from "@athena/server";
import { api } from "./api.ts";
import { FolderField } from "./FolderField.tsx";
import { ClockIcon, PlusIcon } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { ago, base, hueFor, initials, modelName, until } from "./util.ts";
import { RefreshModels } from "./models.tsx";

const POWERS: { key: keyof TaskPowers; label: string; hint: string }[] = [
  { key: "edit", label: "Edit files", hint: "create and change files in the folder" },
  { key: "commands", label: "Run commands", hint: "commands that change things (looking around is always allowed)" },
  { key: "mcp", label: "MCP tools", hint: "tools from your configured MCP servers" },
];

export function Tasks({ recent, models, onOpen }: { recent: string[]; models: string[]; onOpen: (sessionId: string) => void }) {
  const [tasks, setTasks] = useState<TaskView[]>();
  const [editing, setEditing] = useState<TaskView | "new">();
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [busy, setBusy] = useState<string>();

  const refresh = useCallback(() => api.tasks().then((r) => setTasks(r.tasks)).catch((e: Error) => setError(e.message)), []);
  useEffect(() => {
    void refresh();
    const t = setInterval(refresh, 10_000);
    return () => clearInterval(t);
  }, [refresh]);

  const act = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    setError("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <main className="card chat tasks-page">
      <div className="card-head">
        <h2>Scheduled tasks</h2>
        <button className="btn small primary" onClick={() => setEditing("new")}>
          <PlusIcon /> New task
        </button>
      </div>
      <div className="tasks-body">
        {error && <p className="note error">{error}</p>}
        {tasks?.length === 0 && (
          <div className="empty">
            <div className="welcome">
              <span className="hero-mark tasks-hero">
                <ClockIcon />
              </span>
              <h2>Nothing scheduled</h2>
              <p>Tasks run a prompt on their own: once, every so often, on chosen days, or on a cron schedule. You can also ask Athena in a conversation to set one up.</p>
              <button className="btn primary" onClick={() => setEditing("new")}>
                New task
              </button>
            </div>
          </div>
        )}
        <div className="task-list">
          {tasks?.map((t) => (
            <article key={t.id} className={`task ${t.active ? "" : "paused"}`}>
              <div className="task-top">
                <span className="session-avatar" style={{ background: hueFor(t.workspace) }} title={t.workspace}>
                  {initials(t.workspace)}
                </span>
                <div className="task-head">
                  <h3>{t.title}</h3>
                  <span className="task-sub">
                    {t.scheduleText} · {base(t.workspace)}
                    {t.model ? ` · ${modelName(t.model)}` : ""}
                  </span>
                </div>
                <span className={`task-state ${t.running ? "running" : t.active ? "on" : "off"}`}>{t.running ? "Running" : t.active ? (t.nextRunAt ? until(t.nextRunAt) : "Done") : "Paused"}</span>
              </div>
              <p className="task-prompt">{t.prompt}</p>
              <div className="task-powers">
                <span className="power on">Read files & web</span>
                {POWERS.filter((p) => t.powers[p.key]).map((p) => (
                  <span key={p.key} className="power on">
                    {p.label}
                  </span>
                ))}
              </div>
              {t.lastResult && t.lastRunAt && (
                <div className={`task-last ${t.lastResult.ok ? "ok" : "failed"}`}>
                  <span>{t.lastResult.ok ? "✓" : "✕"}</span>
                  <span className="task-last-text">
                    {t.lastResult.summary}
                    <span className="muted"> · {ago(t.lastRunAt)}</span>
                  </span>
                </div>
              )}
              <div className="task-actions">
                {t.sessionId && (
                  <button className="btn small" onClick={() => onOpen(t.sessionId!)}>
                    Open conversation
                  </button>
                )}
                <button className="btn small" disabled={busy === t.id || t.running} onClick={() => act(t.id, () => api.runTask(t.id))}>
                  {busy === t.id ? "Running…" : "Run now"}
                </button>
                <button className="btn small" disabled={busy === t.id} onClick={() => act(t.id, () => api.updateTask(t.id, { active: !t.active }))}>
                  {t.active ? "Pause" : "Resume"}
                </button>
                <button className="btn small" onClick={() => setEditing(t)}>
                  Edit
                </button>
                {confirmDelete === t.id ? (
                  <span className="confirm">
                    Delete this task?
                    <button className="btn small danger" onClick={() => (setConfirmDelete(undefined), act(t.id, () => api.deleteTask(t.id)))}>
                      Delete
                    </button>
                    <button className="btn small" onClick={() => setConfirmDelete(undefined)}>
                      Keep
                    </button>
                  </span>
                ) : (
                  <button className="btn small" onClick={() => setConfirmDelete(t.id)}>
                    Delete
                  </button>
                )}
              </div>
            </article>
          ))}
        </div>
      </div>
      {editing && (
        <TaskForm
          task={editing === "new" ? undefined : editing}
          recent={recent}
          models={models}
          onClose={() => setEditing(undefined)}
          onSaved={() => {
            setEditing(undefined);
            void refresh();
          }}
        />
      )}
    </main>
  );
}

type Kind = Schedule["kind"];
const KIND_LABEL: Record<Kind, string> = { once: "Once", every: "Every so often", daily: "On chosen days, at a time", cron: "Cron expression" };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
type Unit = keyof typeof UNITS;
const pad = (n: number) => String(n).padStart(2, "0");

function TaskForm({ task, recent, models, onClose, onSaved }: { task?: TaskView; recent: string[]; models: string[]; onClose: () => void; onSaved: () => void }) {
  const s = task?.schedule;
  const tomorrow = new Date(Date.now() + 86_400_000);
  const onceAt = new Date(s?.kind === "once" ? s.at : tomorrow.setHours(9, 0, 0, 0));
  const [title, setTitle] = useState(task?.title ?? "");
  const [prompt, setPrompt] = useState(task?.prompt ?? "");
  const [workspace, setWorkspace] = useState(task?.workspace ?? recent[0] ?? "");
  const [model, setModel] = useState(task?.model ?? "");
  const [kind, setKind] = useState<Kind>(s?.kind ?? "daily");
  const [date, setDate] = useState(`${onceAt.getFullYear()}-${pad(onceAt.getMonth() + 1)}-${pad(onceAt.getDate())}`);
  const [time, setTime] = useState(s?.kind === "daily" ? s.time : `${pad(onceAt.getHours())}:${pad(onceAt.getMinutes())}`);
  const everyMinutes = s?.kind === "every" ? s.minutes : 60;
  const startUnit: Unit = everyMinutes % 1440 === 0 ? "days" : everyMinutes % 60 === 0 ? "hours" : "minutes";
  const [unit, setUnit] = useState<Unit>(startUnit);
  const [amount, setAmount] = useState(String(everyMinutes / UNITS[startUnit]));
  const [days, setDays] = useState<number[]>(s?.kind === "daily" ? (s.days ?? []) : [1, 2, 3, 4, 5]);
  const [cron, setCron] = useState(s?.kind === "cron" ? s.expr : "0 9 * * 1-5");
  const [powers, setPowers] = useState<TaskPowers>(task?.powers ?? {});
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const schedule = (): Schedule => {
    switch (kind) {
      case "once": {
        const m = `${date} ${time}`.trim().match(/^(\d{4})-(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{2})$/);
        if (!m) throw new Error("Write the date as 2026-11-12 and the time as 09:30.");
        return { kind, at: new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])).getTime() };
      }
      case "every":
        return { kind, minutes: Number(amount) * UNITS[unit] };
      case "daily":
        return { kind, time, days };
      case "cron":
        return { kind, expr: cron };
    }
  };

  const save = async () => {
    setSaving(true);
    setError("");
    try {
      const body: TaskInput = { title, prompt, workspace, model, schedule: schedule(), powers };
      if (task) await api.updateTask(task.id, body);
      else await api.createTask(body);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setSaving(false);
    }
  };

  return (
    <div className="overlay" onClick={onClose}>
      <div className="dialog" role="dialog" aria-label={task ? "Edit task" : "New task"} onClick={(e) => e.stopPropagation()}>
        <h2>{task ? "Edit task" : "New task"}</h2>
        <label className="field">
          <span className="label">Name</span>
          <input className="text-input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Morning news summary" />
        </label>
        <label className="field">
          <span className="label">What Athena should do each time</span>
          <textarea className="text-input" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Search for news about local AI models from the last day and summarize the three most important items." />
        </label>
        <div className="field">
          <span className="label">When</span>
          <Menu
            id="task-kind"
            label="Schedule"
            className="field-menu"
            value={kind}
            onChange={setKind}
            options={(Object.keys(KIND_LABEL) as Kind[]).map((k) => ({ value: k, label: KIND_LABEL[k] }))}
            trigger={<span className="field-value">{KIND_LABEL[kind]}</span>}
          />
        </div>
        {kind === "once" && (
          <div className="field-row">
            <label className="field">
              <span className="label">Date</span>
              <input className="text-input" inputMode="numeric" value={date} onChange={(e) => setDate(e.target.value)} placeholder="2026-11-12" />
            </label>
            <label className="field">
              <span className="label">Time</span>
              <input className="text-input" inputMode="numeric" value={time} onChange={(e) => setTime(e.target.value)} placeholder="09:30" />
            </label>
          </div>
        )}
        {kind === "every" && (
          <div className="field-row">
            <label className="field">
              <span className="label">Every</span>
              <input className="text-input" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </label>
            <div className="field">
              <span className="label">Unit</span>
              <Menu
                id="task-unit"
                label="Unit"
                className="field-menu"
                value={unit}
                onChange={setUnit}
                options={(Object.keys(UNITS) as Unit[]).map((u) => ({ value: u, label: u }))}
                trigger={<span className="field-value">{unit}</span>}
              />
            </div>
          </div>
        )}
        {kind === "daily" && (
          <>
            <label className="field">
              <span className="label">Time</span>
              <input className="text-input" inputMode="numeric" value={time} onChange={(e) => setTime(e.target.value)} placeholder="08:30" />
            </label>
            <div className="field">
              <span className="label">Days {days.length === 0 || days.length === 7 ? "(every day)" : ""}</span>
              <div className="day-chips">
                {DAYS.map((d, i) => (
                  <button key={d} type="button" className={days.includes(i) ? "on" : ""} onClick={() => setDays((x) => (x.includes(i) ? x.filter((y) => y !== i) : [...x, i].sort()))}>
                    {d}
                  </button>
                ))}
              </div>
            </div>
          </>
        )}
        {kind === "cron" && (
          <label className="field">
            <span className="label">Cron (minute hour day month weekday)</span>
            <input className="text-input mono" value={cron} onChange={(e) => setCron(e.target.value)} placeholder="30 8 * * 1-5" />
          </label>
        )}
        <FolderField recent={recent} value={workspace} onChange={setWorkspace} onError={setError} />
        <div className="field">
          <span className="label">Model</span>
          <Menu
            id="task-model"
            label="Model"
            className="field-menu"
            value={model}
            onChange={setModel}
            options={[{ value: "", label: "Server default" }, ...models.map((m) => ({ value: m, label: modelName(m), hint: m.split(":")[0] }))]}
            trigger={<span className="field-value">{model ? modelName(model) : "Server default"}</span>}
            footer={() => <RefreshModels />}
          />
        </div>
        <div className="field">
          <span className="label">What it may do</span>
          <p className="field-help">Reading files and the web is always allowed. Nobody is there to answer questions, so anything else that needs permission is declined unless you allow it here.</p>
          <div className="powers">
            {POWERS.map((p) => (
              <label key={p.key} className={`power-toggle ${powers[p.key] ? "on" : ""}`}>
                <input type="checkbox" checked={!!powers[p.key]} onChange={(e) => setPowers((x) => ({ ...x, [p.key]: e.target.checked }))} />
                <span>
                  <strong>{p.label}</strong>
                  <span className="muted">{p.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </div>
        {error && <p className="note error">{error}</p>}
        <div className="actions">
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" onClick={save} disabled={!prompt.trim() || !workspace || saving}>
            {saving ? "Saving…" : task ? "Save" : "Create task"}
          </button>
        </div>
      </div>
    </div>
  );
}
