// What Athena remembers across conversations: about you, and about each project.

import { useCallback, useEffect, useState } from "react";
import type { Fact } from "@athena/core";
import { api } from "./api.ts";
import { MemoryIcon } from "./icons.tsx";
import { Menu } from "./Menu.tsx";
import { ago, base, hueFor, initials } from "./util.ts";

export function MemoryPage({ recent }: { recent: string[] }) {
  const [facts, setFacts] = useState<Fact[]>();
  const [error, setError] = useState("");
  const refresh = useCallback(() => api.memories().then((r) => setFacts(r.memories)).catch((e: Error) => setError(e.message)), []);
  useEffect(() => void refresh(), [refresh]);

  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try {
      await fn();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const user = facts?.filter((f) => f.scope === "user") ?? [];
  const projects = [...new Set((facts ?? []).filter((f) => f.scope === "project").map((f) => f.workspace!))].sort();
  const otherFolders = recent.filter((r) => !projects.includes(r));

  return (
    <main className="card chat tasks-page">
      <div className="card-head">
        <h2>Memory</h2>
      </div>
      <div className="tasks-body">
        <div className="task-list">
          <p className="field-help memory-intro">
            Athena saves things worth remembering on its own and mentions it in the conversation. Facts about you reach every conversation; facts about a project reach conversations in that folder. Change or delete anything here.
          </p>
          {error && <p className="note error">{error}</p>}
          <Section title="About you" facts={user} onAdd={(text) => run(() => api.addMemory({ scope: "user", text }))} run={run} />
          {projects.map((w) => (
            <Section
              key={w}
              title={base(w)}
              folder={w}
              facts={(facts ?? []).filter((f) => f.scope === "project" && f.workspace === w)}
              onAdd={(text) => run(() => api.addMemory({ scope: "project", text, workspace: w }))}
              run={run}
            />
          ))}
          {otherFolders.length > 0 && (
            <AddProject folders={otherFolders} onAdd={(workspace, text) => run(() => api.addMemory({ scope: "project", text, workspace }))} />
          )}
        </div>
      </div>
    </main>
  );
}

function Section({ title, folder, facts, onAdd, run }: { title: string; folder?: string; facts: Fact[]; onAdd: (text: string) => Promise<void>; run: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [text, setText] = useState("");
  return (
    <section className="task memory-section">
      <div className="task-top">
        {folder ? (
          <span className="session-avatar" style={{ background: hueFor(folder) }} title={folder}>
            {initials(folder)}
          </span>
        ) : (
          <span className="session-avatar memory-avatar">
            <MemoryIcon />
          </span>
        )}
        <div className="task-head">
          <h3>{title}</h3>
          <span className="task-sub">{folder ?? "every conversation"} · {facts.length} {facts.length === 1 ? "memory" : "memories"}</span>
        </div>
      </div>
      {facts.length === 0 && <p className="muted memory-empty">Nothing yet.</p>}
      <ul className="facts">
        {facts.map((f) => (
          <FactRow key={f.id} fact={f} run={run} />
        ))}
      </ul>
      <form
        className="memory-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) void onAdd(text).then(() => setText(""));
        }}
      >
        <input className="text-input" value={text} onChange={(e) => setText(e.target.value)} placeholder={folder ? "Add a fact about this project" : "Add something Athena should know about you"} />
        <button className="btn small" type="submit" disabled={!text.trim()}>
          Add
        </button>
      </form>
    </section>
  );
}

function FactRow({ fact, run }: { fact: Fact; run: (fn: () => Promise<unknown>) => Promise<void> }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(fact.text);
  const [confirm, setConfirm] = useState(false);
  if (editing) {
    return (
      <li className="fact editing">
        <textarea className="text-input" rows={2} value={text} onChange={(e) => setText(e.target.value)} autoFocus />
        <span className="fact-actions">
          <button className="btn small primary" onClick={() => run(() => api.updateMemory(fact.id, text)).then(() => setEditing(false))}>
            Save
          </button>
          <button className="btn small" onClick={() => (setText(fact.text), setEditing(false))}>
            Cancel
          </button>
        </span>
      </li>
    );
  }
  return (
    <li className="fact">
      <span className="fact-text">
        {fact.text}
        <span className="muted"> · {ago(fact.updatedAt)}</span>
      </span>
      <span className="fact-actions">
        {confirm ? (
          <>
            <button className="btn small danger" onClick={() => run(() => api.deleteMemory(fact.id))}>
              Delete
            </button>
            <button className="btn small" onClick={() => setConfirm(false)}>
              Keep
            </button>
          </>
        ) : (
          <>
            <button className="btn small" onClick={() => setEditing(true)}>
              Edit
            </button>
            <button className="btn small" onClick={() => setConfirm(true)}>
              Delete
            </button>
          </>
        )}
      </span>
    </li>
  );
}

function AddProject({ folders, onAdd }: { folders: string[]; onAdd: (workspace: string, text: string) => Promise<void> }) {
  const [folder, setFolder] = useState(folders[0]!);
  const [text, setText] = useState("");
  return (
    <section className="task memory-section">
      <div className="task-head">
        <h3>Another project</h3>
        <span className="task-sub">Add a fact for a folder Athena has worked in</span>
      </div>
      <form
        className="memory-add"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) void onAdd(folder, text).then(() => setText(""));
        }}
      >
        <Menu
          id="memory-folder"
          label="Project folder"
          className="field-menu memory-folder"
          value={folder}
          onChange={setFolder}
          options={folders.map((f) => ({ value: f, label: base(f), hint: f }))}
          trigger={<span className="field-value">{base(folder)}</span>}
        />
        <input className="text-input" value={text} onChange={(e) => setText(e.target.value)} placeholder="A fact about that project" />
        <button className="btn small" type="submit" disabled={!text.trim()}>
          Add
        </button>
      </form>
    </section>
  );
}
