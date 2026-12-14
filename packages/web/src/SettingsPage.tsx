// Settings: your own choices, your account, and (for the owner) the server's
// configuration. Server changes ask for your password once every 10 minutes;
// API keys are never shown, only whether they're set.

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, ApiError, type PairedComputer } from "./api.ts";
import { Menu } from "./Menu.tsx";
import { MODES, MODE_LABEL } from "./Chat.tsx";
import { ago, modelName } from "./util.ts";
import { RefreshModels } from "./models.tsx";

type Settings = any;
type Section = "you" | "account" | "models" | "behaviour" | "accounts" | "extensions";
const SECTIONS: { id: Section; label: string; hint: string; owner?: boolean }[] = [
  { id: "you", label: "You", hint: "Model, mode, memory, pages, research" },
  { id: "account", label: "Account & security", hint: "Password, 2FA, devices" },
  { id: "models", label: "Models & providers", hint: "Helpers, engines, API keys, overrides", owner: true },
  { id: "behaviour", label: "Server", hint: "Search, research models, start at login", owner: true },
  { id: "accounts", label: "Accounts", hint: "People on this server", owner: true },
  { id: "extensions", label: "Extensions", hint: "MCP, hooks, skills, commands", owner: true },
];

export default function SettingsPage({
  models,
  embedModels = [],
  thinkingLevels = {},
  onModelsChanged,
}: {
  models: string[];
  embedModels?: string[];
  /** The thinking levels each model's engine has reported, by "provider:model" (known once a model has run). */
  thinkingLevels?: Record<string, string[]>;
  onModelsChanged?: () => void;
}) {
  const [s, setS] = useState<Settings>();
  const [section, setSection] = useState<Section | undefined>(() => (location.pathname.match(/^\/settings\/([\w]+)/)?.[1] as Section | undefined) ?? (innerWidth > 900 ? "you" : undefined));
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [confirm, setConfirm] = useState<{ retry: () => Promise<void> }>();
  const load = useCallback(() => api.settings().then(setS).catch((e: Error) => setError(e.message)), []);
  useEffect(() => void load(), [load]);
  const go = (id: Section | undefined) => {
    history.replaceState(null, "", id ? `/settings/${id}` : "/settings");
    setSection(id);
    setError("");
    setNote("");
  };

  /** Run a server change; if it needs the password, ask, then try again. */
  const server = async (patch: Record<string, unknown>, done = "Saved.") => {
    setError("");
    setNote("");
    const attempt = async () => {
      const r = await api.setServer(patch);
      setNote(r.note ?? done);
      await load();
      if ("providers" in patch) onModelsChanged?.(); // a key or address changes which models there are
    };
    try {
      await attempt();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && e.body.confirm) setConfirm({ retry: attempt });
      else setError((e as Error).message);
    }
  };
  /** Same for other server actions (accounts, skills). */
  const guarded = async (fn: () => Promise<unknown>, done = "Saved.") => {
    setError("");
    setNote("");
    const attempt = async () => {
      await fn();
      setNote(done);
      await load();
    };
    try {
      await attempt();
    } catch (e) {
      if (e instanceof ApiError && e.status === 401 && e.body.confirm) setConfirm({ retry: attempt });
      else setError((e as Error).message);
    }
  };

  if (!s) return <main className="card chat">{error && <p className="note error">{error}</p>}</main>;
  const visible = SECTIONS.filter((x) => !x.owner || s.isOwner);
  const current = visible.find((x) => x.id === section);

  return (
    <main className={`card chat notes-page settings-page ${current ? "has-open" : ""}`}>
      <aside className="notes-list">
        <div className="card-head">
          <h2>Settings</h2>
        </div>
        <nav className="notes-items">
          {visible.map((x) => (
            <button key={x.id} className={`note-item ${x.id === section ? "active" : ""}`} onClick={() => go(x.id)}>
              <span className="note-item-title">{x.label}</span>
              <span className="note-item-excerpt">{x.hint}</span>
            </button>
          ))}
        </nav>
        {s.isOwner && <p className="muted pad settings-file">Saved in {s.configPath}</p>}
      </aside>
      <section className="notes-editor">
        {current && (
          <div className="note-editor">
            <div className="note-head">
              <button className="btn small notes-back" onClick={() => go(undefined)}>
                ← Settings
              </button>
              <h2 className="research-title">{current.label}</h2>
            </div>
            <div className="settings-body">
              {error && <p className="note error">{error}</p>}
              {note && <p className="note ok">{note}</p>}
              {section === "you" && <You s={s} models={models} onSaved={load} onError={setError} save={server} />}
              {section === "account" && <Account s={s} onError={setError} onNote={setNote} />}
              {section === "models" && <Models s={s} models={models} thinkingLevels={thinkingLevels} save={server} />}
              {section === "behaviour" && <Behaviour s={s} embedModels={embedModels} save={server} guarded={guarded} />}
              {section === "accounts" && <Accounts s={s} guarded={guarded} />}
              {section === "extensions" && <Extensions s={s} save={server} guarded={guarded} />}
            </div>
          </div>
        )}
      </section>
      {confirm && (
        <ConfirmPassword
          onCancel={() => setConfirm(undefined)}
          onConfirmed={async () => {
            const retry = confirm.retry;
            setConfirm(undefined);
            try {
              await retry();
            } catch (e) {
              setError((e as Error).message);
            }
          }}
        />
      )}
    </main>
  );
}

function ConfirmPassword({ onCancel, onConfirmed }: { onCancel: () => void; onConfirmed: () => void }) {
  const [pw, setPw] = useState("");
  const [error, setError] = useState("");
  return (
    <div className="overlay" onClick={onCancel}>
      <form
        className="dialog"
        role="dialog"
        aria-label="Confirm your password"
        onClick={(e) => e.stopPropagation()}
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api.confirmPassword(pw);
            onConfirmed();
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <h2>Confirm your password</h2>
        <p className="muted">Changing server settings needs your password. You won't be asked again for 10 minutes.</p>
        <input className="text-input" type="password" autoFocus autoComplete="current-password" value={pw} onChange={(e) => setPw(e.target.value)} />
        {error && <p className="note error">{error}</p>}
        <div className="actions">
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button className="btn primary" disabled={!pw}>
            Confirm
          </button>
        </div>
      </form>
    </div>
  );
}

// ---------- small building blocks ----------

function Row({ label, hint, children, everyone }: { label: string; hint?: ReactNode; children: ReactNode; everyone?: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-label">
        <span>{label}</span>
        {hint && <span className="muted">{hint}</span>}
      </div>
      <div className="set-control">{children}</div>
      {everyone && (
        <div className="set-everyone">
          <span className="muted">Default for everyone</span>
          {everyone}
        </div>
      )}
    </div>
  );
}

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} className={`switch ${on ? "on" : ""}`} onClick={() => onChange(!on)}>
      <span />
    </button>
  );
}

function ModelPick({ id, value, models, onChange, emptyLabel }: { id: string; value: string | undefined; models: string[]; onChange: (v: string | null) => void; emptyLabel: string }) {
  const list = value && !models.includes(value) ? [value, ...models] : models;
  return (
    <Menu
      id={id}
      label="Model"
      className="field-menu"
      value={value ?? ""}
      onChange={(v) => onChange(v || null)}
      options={[{ value: "", label: emptyLabel }, ...list.map((m) => ({ value: m, label: modelName(m), hint: m.split(":")[0] }))]}
      trigger={<span className="field-value">{value ? modelName(value) : emptyLabel}</span>}
      footer={() => <RefreshModels />}
    />
  );
}

/** A choice that may follow the server's default. */
function TriState({ id, value, fallback, onChange }: { id: string; value: boolean | undefined; fallback: boolean; onChange: (v: boolean | null) => void }) {
  const v = value === undefined ? "default" : value ? "on" : "off";
  const label = { default: `Default (${fallback ? "on" : "off"})`, on: "On", off: "Off" };
  return (
    <Menu
      id={id}
      label="Choice"
      className="field-menu set-menu"
      value={v}
      onChange={(x) => onChange(x === "default" ? null : x === "on")}
      options={(["default", "on", "off"] as const).map((x) => ({ value: x, label: label[x] }))}
      trigger={<span className="field-value">{label[v]}</span>}
    />
  );
}

// ---------- sections ----------

function You({ s, models, onSaved, onError, save }: { s: Settings; models: string[]; onSaved: () => void; onError: (m: string) => void; save: (p: Record<string, unknown>, done?: string) => Promise<void> }) {
  const p = s.personal ?? {};
  const d = s.defaults;
  const owner = s.isOwner;
  const set = (patch: Record<string, unknown>) => api.setPersonal(patch).then(onSaved, (e: Error) => onError(e.message));
  const modeLabel = (m: string) => MODE_LABEL[m as keyof typeof MODE_LABEL] ?? m;
  return (
    <>
      <p className="muted">
        Your choices for new conversations. "Default" follows {owner ? "the default for everyone, which you set below each one" : "the server's setting"}.
      </p>
      <Row
        label="Model"
        hint="New conversations start with it"
        everyone={owner && <ModelPick id="e-model" value={d.defaultModel} models={models} emptyLabel="None" onChange={(v) => save({ defaultModel: v })} />}
      >
        <ModelPick id="p-model" value={p.defaultModel} models={models} emptyLabel={`Default (${d.defaultModel ? modelName(d.defaultModel) : "none"})`} onChange={(v) => set({ defaultModel: v })} />
      </Row>
      <Row
        label="Starting permission mode"
        everyone={
          owner && (
            <Menu
              id="e-mode"
              label="Default mode for everyone"
              className="field-menu set-menu"
              value={d.defaultMode}
              onChange={(v) => save({ defaultMode: v })}
              options={MODES.map((m) => ({ value: m, label: MODE_LABEL[m] }))}
              trigger={<span className="field-value">{modeLabel(d.defaultMode)}</span>}
            />
          )
        }
      >
        <Menu
          id="p-mode"
          label="Mode"
          className="field-menu set-menu"
          value={p.defaultMode ?? ""}
          onChange={(v) => set({ defaultMode: v || null })}
          options={[{ value: "", label: `Default (${modeLabel(d.defaultMode)})` }, ...MODES.map((m) => ({ value: m, label: MODE_LABEL[m] }))]}
          trigger={<span className="field-value">{p.defaultMode ? modeLabel(p.defaultMode) : `Default (${modeLabel(d.defaultMode)})`}</span>}
        />
      </Row>
      <Row
        label="Long-term memory"
        hint="Athena keeps facts about you and your projects across conversations"
        everyone={owner && <Toggle label="Memory for everyone" on={d.longTermMemory} onChange={(v) => save({ longTermMemory: v })} />}
      >
        <TriState id="p-mem" value={p.longTermMemory} fallback={d.longTermMemory} onChange={(v) => set({ longTermMemory: v })} />
      </Row>
      <Row
        label="Pages for long answers"
        hint="Reviews, comparisons, explanations and reports open as a page"
        everyone={owner && <Toggle label="Pages for everyone" on={d.autoPages} onChange={(v) => save({ autoPages: v })} />}
      >
        <TriState id="p-pages" value={p.autoPages} fallback={d.autoPages} onChange={(v) => set({ autoPages: v })} />
      </Row>
      <Row
        label="Research in the background"
        hint="Off: research is part of the reply. On: the conversation stays free and hears back when it's done"
        everyone={owner && <Toggle label="Background research for everyone" on={d.researchInBackground} onChange={(v) => save({ research: { inBackground: v } })} />}
      >
        <TriState id="p-research" value={p.researchInBackground} fallback={d.researchInBackground} onChange={(v) => set({ researchInBackground: v })} />
      </Row>
      <Row
        label="Code mode (experimental)"
        hint="Athena writes short JavaScript scripts that call its tools, doing several steps per reply. Works best with larger models. Applies to new conversations"
        everyone={owner && <Toggle label="Code mode for everyone" on={d.codeMode} onChange={(v) => save({ codeMode: v })} />}
      >
        <TriState id="p-code" value={p.codeMode} fallback={d.codeMode} onChange={(v) => set({ codeMode: v })} />
      </Row>
    </>
  );
}

function Account({ s, onError, onNote }: { s: Settings; onError: (m: string) => void; onNote: (m: string) => void }) {
  const [cur, setCur] = useState("");
  const [next, setNext] = useState("");
  const [pw2, setPw2] = useState("");
  const [totp, setTotp] = useState<{ secret: string; uri: string; qr: string }>();
  const [code, setCode] = useState("");
  if (s.me.local)
    return (
      <>
        <p className="muted">You're using Athena on this computer, without a login. Accounts and two-factor codes apply to logins from the web.</p>
        <Computers onError={onError} onNote={onNote} />
      </>
    );
  return (
    <>
      <p className="muted">
        Signed in as <strong>{s.me.username}</strong> ({s.me.role}).
      </p>
      <h3>Change password</h3>
      <form
        className="set-form"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api.changePassword(cur, next);
            location.reload(); // every login, this one too, has to sign in again
          } catch (err) {
            onError((err as Error).message);
          }
        }}
      >
        <input className="text-input" type="password" autoComplete="current-password" placeholder="Current password" value={cur} onChange={(e) => setCur(e.target.value)} />
        <input className="text-input" type="password" autoComplete="new-password" placeholder="New password (a few words is best)" value={next} onChange={(e) => setNext(e.target.value)} />
        <button className="btn small primary" disabled={!cur || !next}>
          Change password
        </button>
        <p className="field-help">Changing it signs out every device, this one included.</p>
      </form>
      <h3>Two-factor codes</h3>
      {!totp ? (
        <form
          className="set-form"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              setTotp(await api.start2fa(pw2));
            } catch (err) {
              onError((err as Error).message);
            }
          }}
        >
          <p className="field-help">Move your codes to a new phone or authenticator app.</p>
          <input className="text-input" type="password" autoComplete="current-password" placeholder="Your password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
          <button className="btn small" disabled={!pw2}>
            Set up a new authenticator
          </button>
        </form>
      ) : (
        <form
          className="set-form"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api.confirm2fa(code);
              location.reload();
            } catch (err) {
              onError((err as Error).message);
            }
          }}
        >
          <p className="field-help">Scan this with your authenticator app, then type the code it shows. Your old codes stop working once this is confirmed.</p>
          <div className="qr" dangerouslySetInnerHTML={{ __html: totp.qr }} />
          <code className="secret">{totp.secret}</code>
          <input className="text-input" inputMode="numeric" autoComplete="one-time-code" placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} />
          <button className="btn small primary" disabled={code.length < 6}>
            Confirm
          </button>
        </form>
      )}
      <h3>Other devices</h3>
      <button className="btn small" onClick={() => api.signOutOthers().then(() => onNote("Signed out everywhere else."), (e: Error) => onError(e.message))}>
        Sign out all other devices
      </button>
      <Computers onError={onError} onNote={onNote} />
    </>
  );
}

/** Computers paired with athena-connect: each can give Athena one of its folders while its terminal is open. */
function Computers({ onError, onNote }: { onError: (m: string) => void; onNote: (m: string) => void }) {
  const [list, setList] = useState<PairedComputer[]>();
  const load = useCallback(() => api.devices().then((r) => setList(r.devices), (e: Error) => onError(e.message)), [onError]);
  useEffect(() => void load(), [load]);
  const remove = async (c: PairedComputer) => {
    const live = c.connected.length ? ` Its open connection${c.connected.length > 1 ? "s" : ""} will end now.` : "";
    if (!confirm(`Remove ${c.name}? It won't be able to give Athena access to its folders until it's paired again.${live}`)) return;
    try {
      await api.removeDevice(c.id);
      onNote(`Removed ${c.name}.`);
      await load();
    } catch (e) {
      onError((e as Error).message);
    }
  };
  return (
    <>
      <h3>Computers with athena-connect</h3>
      <p className="field-help">
        Run <code>athena-connect</code> in a folder on another computer to give Athena access to that folder only, until its terminal closes. Pair a computer once with <code>athena-connect login {location.origin}</code>.
      </p>
      {!list ? (
        <p className="muted">Loading…</p>
      ) : !list.length ? (
        <p className="muted">No computers paired yet.</p>
      ) : (
        <ul className="set-list">
          {list.map((c) => (
            <li key={c.id} className="set-card">
              <div className="set-card-head">
                <strong className="ellipsis">{c.name}</strong>
                <button className="btn small" onClick={() => remove(c)}>
                  Remove
                </button>
              </div>
              <div className="computer-info">
                <span className="muted">
                  Paired {ago(c.createdAt)}
                  {c.lastSeen ? ` · last connected ${ago(c.lastSeen)}` : " · never connected"}
                </span>
                {c.connected.map((x) => (
                  <a key={x.session} className="set-live" href={`/s/${x.session}`}>
                    ● Connected now: {x.folder}
                  </a>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const PROVIDER_TYPES = ["ollama", "openai-compat", "anthropic", "gemini"] as const;

function Models({ s, models, thinkingLevels, save }: { s: Settings; models: string[]; thinkingLevels: Record<string, string[]>; save: (p: Record<string, unknown>, done?: string) => Promise<void> }) {
  const c = s.server;
  const providers = Object.entries((c.providers ?? {}) as Record<string, any>);
  const [ctx, setCtx] = useState(String(c.contextWindow ?? ""));
  const [adding, setAdding] = useState({ name: "", type: "openai-compat" as (typeof PROVIDER_TYPES)[number], baseUrl: "", apiKey: "" });
  // Online services only work with the person's own key, so they're added with it.
  const needsKey = adding.type === "anthropic" || adding.type === "gemini";
  const takesKey = adding.type !== "ollama";
  const [overrides, setOverrides] = useState<[string, any][]>(Object.entries(c.models ?? {}));
  return (
    <>
      <Row label="Helper model" hint="Runs subagents; a smaller one is faster">
        <ModelPick id="s-helper" value={c.subagentModel} models={models} emptyLabel="Same as the conversation" onChange={(v) => save({ subagentModel: v })} />
      </Row>
      <Row label="Summarizer" hint="Writes conversation summaries">
        <ModelPick id="s-sum" value={c.summarizer} models={models} emptyLabel="The model in use" onChange={(v) => save({ summarizer: v })} />
      </Row>
      <Row label="Research decisions" hint="Research's quick judgments (is a page on topic, does a quote back a claim); a small model is enough, on any engine">
        <ModelPick id="s-s1" value={c.research?.system1Model} models={models} emptyLabel="The research model" onChange={(v) => save({ research: { system1Model: v ?? null } })} />
      </Row>
      <Row label="Default context window" hint="Tokens, for engines that need it set (Ollama, Apollo)">
        <form className="inline-form" onSubmit={(e) => (e.preventDefault(), save({ contextWindow: ctx ? Number(ctx) : null }))}>
          <input className="text-input" inputMode="numeric" value={ctx} onChange={(e) => setCtx(e.target.value)} placeholder="each model's own" />
          <button className="btn small">Save</button>
        </form>
      </Row>

      <h3>Providers</h3>
      {!s.secure && <p className="note warn">You're connected without HTTPS, so API keys can't be entered from here. Use HTTPS or this computer.</p>}
      {providers.map(([name, p]) => (
        <Provider key={name} name={name} p={p} secure={s.secure} save={save} />
      ))}
      <form
        className="set-card inline-form wrap"
        onSubmit={(e) => {
          e.preventDefault();
          void save(
            { providers: { [adding.name]: { type: adding.type, ...(adding.baseUrl ? { baseUrl: adding.baseUrl } : {}), ...(takesKey && adding.apiKey ? { apiKey: adding.apiKey } : {}) } } },
            `Added ${adding.name}.`,
          ).then(() => setAdding((a) => ({ ...a, apiKey: "" })));
        }}
      >
        <strong>Add a provider</strong>
        <input className="text-input" placeholder="Name, e.g. strata" value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
        <Menu
          id="new-provider-type"
          label="Type"
          className="field-menu set-menu"
          value={adding.type}
          onChange={(type) => setAdding({ ...adding, type, name: adding.name || (type === "openai-compat" ? "" : type) })}
          options={PROVIDER_TYPES.map((t) => ({ value: t, label: t }))}
          trigger={<span className="field-value">{adding.type}</span>}
        />
        <input
          className="text-input"
          placeholder={needsKey ? "Address (leave empty for the usual one)" : "Address, e.g. http://localhost:8080/v1"}
          value={adding.baseUrl}
          onChange={(e) => setAdding({ ...adding, baseUrl: e.target.value })}
        />
        {takesKey && (
          <input
            className="text-input"
            type="password"
            autoComplete="off"
            placeholder={!s.secure ? "Needs HTTPS or this computer" : needsKey ? "Your API key" : "API key, if it needs one"}
            disabled={!s.secure}
            value={adding.apiKey}
            onChange={(e) => setAdding({ ...adding, apiKey: e.target.value })}
          />
        )}
        <button className="btn small primary" disabled={!/^[\w.-]+$/.test(adding.name) || (needsKey && !adding.apiKey)}>
          Add
        </button>
      </form>

      <h3>Per-model overrides</h3>
      <p className="field-help">Force a model's help level, context window or thinking, when the automatic choice is wrong.</p>
      {overrides.map(([model, o], i) => (
        <div key={i} className="set-card override">
          <input className="text-input mono" placeholder="provider:model" value={model} onChange={(e) => setOverrides(overrides.map((x, j) => (j === i ? [e.target.value, x[1]] : x)))} />
          <Menu
            id={`ov-tier-${i}`}
            label="Tier"
            className="field-menu set-menu"
            value={o.tier ?? ""}
            onChange={(tier) => setOverrides(overrides.map((x, j) => (j === i ? [x[0], { ...x[1], tier: tier || undefined }] : x)))}
            options={[{ value: "", label: "Automatic tier" }, { value: "small", label: "Small (most help)" }, { value: "standard", label: "Standard" }, { value: "large", label: "Large" }]}
            trigger={<span className="field-value">{o.tier ? `Tier: ${o.tier}` : "Automatic tier"}</span>}
          />
          <input className="text-input" inputMode="numeric" placeholder="Context" value={o.contextWindow ?? ""} onChange={(e) => setOverrides(overrides.map((x, j) => (j === i ? [x[0], { ...x[1], contextWindow: e.target.value ? Number(e.target.value) : undefined }] : x)))} />
          <Menu
            id={`ov-think-${i}`}
            label="Thinking"
            className="field-menu set-menu"
            value={o.thinking ?? ""}
            onChange={(thinking) => setOverrides(overrides.map((x, j) => (j === i ? [x[0], { ...x[1], thinking: thinking || undefined }] : x)))}
            // The model's default, and the levels its engine reported for it (once it has run): nothing else.
            options={[{ value: "", label: "Thinking: model default" }, ...(thinkingLevels[model] ?? []).map((t) => ({ value: t, label: `Thinking: ${t}` }))]}
            trigger={<span className="field-value">{o.thinking ? `Thinking: ${o.thinking}` : "Thinking: model default"}</span>}
          />
          <button className="btn small" onClick={() => setOverrides(overrides.filter((_, j) => j !== i))}>
            Remove
          </button>
        </div>
      ))}
      <div className="inline-form">
        <button className="btn small" onClick={() => setOverrides([...overrides, ["", {}]])}>
          Add an override
        </button>
        <button
          className="btn small primary"
          onClick={() => {
            const next = Object.fromEntries(overrides.filter(([m]) => m.trim()).map(([m, o]) => [m.trim(), Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== ""))]));
            const removed = Object.keys(c.models ?? {}).filter((m) => !(m in next));
            void save({ models: { ...Object.fromEntries(removed.map((m) => [m, null])), ...Object.fromEntries(Object.entries(next).map(([m, o]) => [m, { ...Object.fromEntries(["tier", "contextWindow", "thinking", "textTools", "temperature"].map((k) => [k, null])), ...o }])) } });
          }}
        >
          Save overrides
        </button>
      </div>
    </>
  );
}

function Provider({ name, p, secure, save }: { name: string; p: any; secure: boolean; save: (patch: Record<string, unknown>, done?: string) => Promise<void> }) {
  const [url, setUrl] = useState(p.baseUrl ?? "");
  const [key, setKey] = useState("");
  const [confirm, setConfirm] = useState(false);
  const takesKey = p.type !== "ollama";
  const k = p.apiKey ?? { set: false };
  return (
    <div className="set-card">
      <div className="set-card-head">
        <strong>{name}</strong>
        <span className="muted">{p.type}</span>
        <span className="spacer" />
        {confirm ? (
          <span className="confirm">
            <button className="btn small danger" onClick={() => save({ providers: { [name]: null } }, `Removed ${name}.`)}>
              Remove
            </button>
            <button className="btn small" onClick={() => setConfirm(false)}>
              Keep
            </button>
          </span>
        ) : (
          <button className="btn small" onClick={() => setConfirm(true)}>
            Remove
          </button>
        )}
      </div>
      <form className="inline-form" onSubmit={(e) => (e.preventDefault(), save({ providers: { [name]: { baseUrl: url || null } } }))}>
        <input className="text-input" placeholder={p.type === "ollama" ? "http://127.0.0.1:11434 (default)" : "Address (default for this type)"} value={url} onChange={(e) => setUrl(e.target.value)} />
        <button className="btn small">Save address</button>
      </form>
      {takesKey && (
        <div className="key-row">
          <span className={`key-state ${k.set ? "set" : ""}`}>{k.set ? (k.last4 ? `Key set, ending ${k.last4}` : `Key from $${k.env}`) : k.env ? `No key (or set $${k.env})` : "No key"}</span>
          <form
            className="inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void save({ providers: { [name]: { apiKey: key } } }, "Key saved.").then(() => setKey(""));
            }}
          >
            <input className="text-input" type="password" autoComplete="off" placeholder={secure ? (k.set ? "Replace the key" : "Paste the API key") : "Needs HTTPS or this computer"} disabled={!secure} value={key} onChange={(e) => setKey(e.target.value)} />
            <button className="btn small primary" disabled={!key || !secure}>
              Save key
            </button>
            {k.last4 && (
              <button type="button" className="btn small" onClick={() => save({ providers: { [name]: { apiKey: "" } } }, "Key removed.")}>
                Remove key
              </button>
            )}
          </form>
        </div>
      )}
    </div>
  );
}

function Behaviour({ s, embedModels, save, guarded }: { s: Settings; embedModels: string[]; save: (p: Record<string, unknown>, done?: string) => Promise<void>; guarded: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const c = s.server;
  const [search, setSearch] = useState(c.search?.url ?? "");
  return (
    <>
      <p className="muted">Settings for the server itself. Model, mode, memory, pages and research defaults are under You.</p>
      <h3>Reaching Athena</h3>
      <Website s={s} save={save} guarded={guarded} />
      <h3>Running</h3>
      <Row label="Start at login" hint="The server runs as a service: starts at boot, keeps running when you log out. Takes effect the next time `athena serve` runs.">
        <Toggle label="Start at login" on={c.server?.startAtLogin !== false} onChange={(v) => save({ server: { startAtLogin: v } })} />
      </Row>
      <Row label="Checks from requests" hint="In conversations about code Athena can run, it first turns what you asked for into small test programs (one extra model call), then runs them to see what works. Applies to new conversations">
        <Toggle label="Checks from requests" on={c.checks?.enabled === true} onChange={(v) => save({ checks: { enabled: v } })} />
      </Row>
      <Row label="Search engine" hint="A SearXNG-compatible address (SearXNG, degoog)">
        <form className="inline-form" onSubmit={(e) => (e.preventDefault(), save({ search: search ? { url: search } : null }))}>
          <input className="text-input" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="http://localhost:8888/api" />
          <button className="btn small">Save</button>
        </form>
      </Row>
      <Row label="Research embeddings" hint="An embedding model on any engine that serves them (Ollama, llama.cpp, LM Studio, vLLM, Gemini). Without one, research matches words instead.">
        <ModelPick id="s-emb" value={c.research?.embedModel} models={embedModels} emptyLabel="None: research matches words" onChange={(v) => save({ research: { embedModel: v } })} />
      </Row>
    </>
  );
}

/** Where Athena is reached from other devices, and how it listens. */
function Website({ s, save, guarded }: { s: Settings; save: (p: Record<string, unknown>, done?: string) => Promise<void>; guarded: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const srv = s.server.server ?? {};
  const [origin, setOrigin] = useState(srv.publicOrigin ?? "");
  const [port, setPort] = useState(String(srv.port ?? ""));
  const [restarting, setRestarting] = useState(false);
  const shared = srv.host === "0.0.0.0" || srv.host === "::";
  const restart = () =>
    guarded(async () => {
      await api.restartServer();
      setRestarting(true);
      // It goes away and comes back: wait, then reload the page.
      await new Promise((r) => setTimeout(r, 1500));
      for (let i = 0; i < 60; i++) {
        if (await fetch("/api/health").then((r) => r.ok, () => false)) return location.reload();
        await new Promise((r) => setTimeout(r, 1000));
      }
      setRestarting(false);
    }, "Restarting…");
  return (
    <>
      <Row
        label="Website address"
        hint={
          <>
            The address people open Athena at, e.g. https://athena.example.com through your reverse proxy. Conversation links (athena rc) use it. Empty: links use{" "}
            <code>{s.network.localAddress}</code>, which works {shared ? "on this network only" : "on this computer only"}.
          </>
        }
      >
        <form className="inline-form" onSubmit={(e) => (e.preventDefault(), save({ server: { publicOrigin: origin.trim().replace(/\/$/, "") || null } }, origin.trim() ? "Website address saved." : "Website address cleared."))}>
          <input className="text-input" value={origin} onChange={(e) => setOrigin(e.target.value)} placeholder={s.network.localAddress} inputMode="url" />
          <button className="btn small">Save</button>
        </form>
      </Row>
      <Row label="Behind a reverse proxy" hint="Turn on when a proxy with HTTPS (Caddy, nginx, Cloudflare) sits in front, so Athena sees real addresses and marks logins secure. Needs a restart.">
        <Toggle label="Behind a reverse proxy" on={!!srv.trustProxy} onChange={(v) => save({ server: { trustProxy: v } }, "Saved. Restart the server to apply it.")} />
      </Row>
      <Row label="Reachable from other devices" hint="Off: only this computer can open Athena. On: other devices on the network (and your proxy) can reach it; they still need to sign in. Needs a restart.">
        <Toggle label="Reachable from other devices" on={shared} onChange={(v) => save({ server: { host: v ? "0.0.0.0" : null } }, "Saved. Restart the server to apply it.")} />
      </Row>
      <Row label="Port" hint="Needs a restart.">
        <form className="inline-form" onSubmit={(e) => (e.preventDefault(), save({ server: { port: port ? Number(port) : null } }, "Saved. Restart the server to apply it."))}>
          <input className="text-input" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} placeholder="9500" />
          <button className="btn small">Save</button>
        </form>
      </Row>
      {s.network.canRestart ? (
        <button className="btn small" disabled={restarting} onClick={restart}>
          {restarting ? "Restarting…" : "Restart server"}
        </button>
      ) : (
        <p className="field-help">To apply changes that need a restart, run athena stop and then athena serve on this computer.</p>
      )}
    </>
  );
}

function Accounts({ s, guarded }: { s: Settings; guarded: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [pw, setPw] = useState("");
  const [made, setMade] = useState<{ username: string; secret: string; qr: string }>();
  const [confirm, setConfirm] = useState<string>();
  return (
    <>
      <div className="set-list">
        {s.accounts.map((a: any) => (
          <div key={a.id} className="set-card set-card-head">
            <span className="session-avatar tiny">{a.username.slice(0, 1).toUpperCase()}</span>
            <strong>{a.username}</strong>
            <span className="muted">
              {a.role} · since {ago(a.createdAt)}
            </span>
            <span className="spacer" />
            {a.role !== "owner" &&
              (confirm === a.id ? (
                <span className="confirm">
                  <button className="btn small danger" onClick={() => guarded(() => api.deleteAccount(a.id), `Removed ${a.username}.`)}>
                    Delete account
                  </button>
                  <button className="btn small" onClick={() => setConfirm(undefined)}>
                    Keep
                  </button>
                </span>
              ) : (
                <button className="btn small" onClick={() => setConfirm(a.id)}>
                  Delete
                </button>
              ))}
          </div>
        ))}
      </div>
      <h3>Add an account</h3>
      {made ? (
        <div className="set-card">
          <p>
            <strong>{made.username}</strong> was added. Give them their password, and have them scan this with an authenticator app (or type the key). It's shown only once.
          </p>
          <div className="qr" dangerouslySetInnerHTML={{ __html: made.qr }} />
          <code className="secret">{made.secret}</code>
          <button className="btn small" onClick={() => setMade(undefined)}>
            Done
          </button>
        </div>
      ) : (
        <form
          className="set-form"
          onSubmit={(e) => {
            e.preventDefault();
            void guarded(async () => {
              const r = await api.addAccount(name, pw);
              setMade({ username: r.account.username, secret: r.secret, qr: r.qr });
              setName("");
              setPw("");
            }, "Account added.");
          }}
        >
          <input className="text-input" placeholder="Username" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          <input className="text-input" type="password" placeholder="Their password (a few words is best)" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
          <button className="btn small primary" disabled={!name || !pw}>
            Add account
          </button>
        </form>
      )}
    </>
  );
}

const kv = (m: Record<string, string> | undefined) => Object.entries(m ?? {}).map(([k, v]) => `${k}=${v}`).join("\n");
const parseKv = (t: string) =>
  Object.fromEntries(
    t
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]),
  );

function Extensions({ s, save, guarded }: { s: Settings; save: (p: Record<string, unknown>, done?: string) => Promise<void>; guarded: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const c = s.server;
  const servers = Object.entries((c.mcpServers ?? {}) as Record<string, any>);
  const [hooks, setHooks] = useState(JSON.stringify(c.hooks ?? {}, null, 2));
  const [hooksError, setHooksError] = useState("");
  const [status, setStatus] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState({ name: "", target: "" });
  const [editing, setEditing] = useState<{ kind: "skills" | "commands"; name: string; text: string; isNew?: boolean; builtin?: boolean }>();
  const toggleList = (key: "disabledSkills" | "disabledCommands", name: string, on: boolean) => {
    const cur: string[] = c[key] ?? [];
    return save({ [key]: on ? cur.filter((n) => n !== name) : [...new Set([...cur, name])] });
  };

  return (
    <>
      <h3>MCP servers</h3>
      <p className="field-help">Tools from other programs. Changes apply to new conversations.</p>
      {servers.map(([name, m]) => (
        <McpServer key={name} name={name} m={m} status={status[name]} secure={s.secure} save={save} onTest={async () => {
          setStatus((x) => ({ ...x, [name]: "Testing…" }));
          const r = await api.testMcp(name).catch((e: Error) => ({ ok: false, error: e.message, tools: 0 }));
          setStatus((x) => ({ ...x, [name]: r.ok ? `Connected: ${r.tools} tools` : `Didn't connect: ${r.error}` }));
        }} />
      ))}
      <form
        className="set-card inline-form wrap"
        onSubmit={(e) => {
          e.preventDefault();
          const t = adding.target.trim();
          const cfg = /^https?:\/\//.test(t) ? { url: t } : { command: t.split(/\s+/)[0], args: t.split(/\s+/).slice(1) };
          void save({ mcpServers: { [adding.name]: cfg } }, `Added ${adding.name}.`);
        }}
      >
        <strong>Add an MCP server</strong>
        <input className="text-input" placeholder="Name" value={adding.name} onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
        <input className="text-input mono" placeholder="Command (npx -y some-mcp) or https:// address" value={adding.target} onChange={(e) => setAdding({ ...adding, target: e.target.value })} />
        <button className="btn small primary" disabled={!/^[\w.-]+$/.test(adding.name) || !adding.target.trim()}>
          Add
        </button>
      </form>

      <h3>Hooks</h3>
      <p className="field-help">
        Your own commands at points in a turn: <code>before_tool</code>, <code>after_tool</code>, <code>prompt</code>, <code>turn_end</code>. Exit code 2 blocks (or, at turn end, continues). Example:{" "}
        <code>{'{"after_tool": [{"match": "write|edit", "command": "npx prettier --write ."}]}'}</code>
      </p>
      <textarea className="text-input mono" rows={8} value={hooks} onChange={(e) => (setHooks(e.target.value), setHooksError(""))} spellCheck={false} />
      {hooksError && <p className="note error">{hooksError}</p>}
      <button
        className="btn small primary"
        onClick={() => {
          let parsed: unknown;
          try {
            parsed = JSON.parse(hooks || "{}");
          } catch (e) {
            return setHooksError(`Not valid JSON: ${(e as Error).message}`);
          }
          void save({ hooks: parsed }, "Hooks saved.");
        }}
      >
        Save hooks
      </button>

      {(["skills", "commands"] as const).map((kind) => (
        <div key={kind}>
          <h3>{kind === "skills" ? "Skills" : "Custom commands"}</h3>
          <p className="field-help">{kind === "skills" ? "Instructions Athena loads when a task matches. Yours are in ~/.athena/skills; Athena's own can be switched off or replaced with your copy." : "Your /commands: a Markdown prompt each, in ~/.athena/commands."}</p>
          <div className="set-list">
            {(s[kind] as any[]).map((x) => (
              <div key={x.name} className="set-card set-card-head">
                <Toggle label={`${x.name} on`} on={x.enabled} onChange={(v) => toggleList(kind === "skills" ? "disabledSkills" : "disabledCommands", x.name, v)} />
                <strong>{kind === "commands" ? `/${x.name}` : x.name}</strong>
                <span className="muted ellipsis">
                  {x.scope === "builtin" ? "built in · " : ""}
                  {x.source ? `from ${x.source.repo} · ` : ""}
                  {x.description}
                </span>
                <span className="spacer" />
                {x.source && (
                  <button className="btn small" title={`Import ${x.name} again from ${x.source.url}`} onClick={() => guarded(() => api.importSkills(x.source.url, [x.name]), `Updated ${x.name} from ${x.source.repo}.`)}>
                    Update
                  </button>
                )}
                <button className="btn small" onClick={() => api.readExtension(kind, x.folder ?? x.name).then((r) => setEditing({ kind, name: x.folder ?? x.name, text: r.text, builtin: r.builtin }))}>
                  {x.scope === "builtin" ? "View" : "Edit"}
                </button>
              </div>
            ))}
          </div>
          <button className="btn small" onClick={() => setEditing({ kind, name: "", text: kind === "skills" ? "---\nname: \ndescription: \n---\n\n" : "---\ndescription: \n---\n\n", isNew: true })}>
            New {kind === "skills" ? "skill" : "command"}
          </button>
          {kind === "skills" && <ImportSkills guarded={guarded} />}
        </div>
      ))}

      {editing && (
        <div className="overlay" onClick={() => setEditing(undefined)}>
          <div className="dialog wide-dialog" role="dialog" aria-label="Edit" onClick={(e) => e.stopPropagation()}>
            <h2>{editing.isNew ? `New ${editing.kind === "skills" ? "skill" : "command"}` : editing.kind === "commands" ? `/${editing.name}` : editing.name}</h2>
            {editing.builtin && <p className="field-help">This is one of Athena's own skills. Saving makes your own copy, which is used instead.</p>}
            {editing.isNew && <input className="text-input" placeholder="Name (letters, digits, - _ .)" value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} />}
            <textarea className="text-input mono" rows={16} value={editing.text} onChange={(e) => setEditing({ ...editing, text: e.target.value })} spellCheck={false} />
            <div className="actions">
              {!editing.isNew && !editing.builtin && (
                <button className="btn danger" onClick={() => guarded(() => api.deleteExtension(editing.kind, editing.name), "Deleted.").then(() => setEditing(undefined))}>
                  Delete
                </button>
              )}
              <span className="spacer" />
              <button className="btn" onClick={() => setEditing(undefined)}>
                Cancel
              </button>
              <button className="btn primary" disabled={!/^[\w.-]+$/.test(editing.name)} onClick={() => guarded(() => api.saveExtension(editing.kind, editing.name, editing.text), "Saved.").then(() => setEditing(undefined))}>
                Save
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

/** Skills from GitHub: find what a repository or folder holds, pick, install. */
function ImportSkills({ guarded }: { guarded: (fn: () => Promise<unknown>, done?: string) => Promise<void> }) {
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [found, setFound] = useState<Awaited<ReturnType<typeof api.findSkills>> & { from: string }>();
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [replace, setReplace] = useState(false);
  const find = async () => {
    setBusy(true);
    setError("");
    setFound(undefined);
    try {
      const r = await api.findSkills(source.trim());
      setFound({ ...r, from: source.trim() });
      // All of them, except ones that would replace a skill of yours from somewhere else.
      setPicked(new Set(r.skills.filter((s) => s.installed !== "other").map((s) => s.name)));
      if (!r.skills.length) setError(`No skills in ${r.repo}: a skill is a folder with a SKILL.md.`);
    } catch (e) {
      setError((e as Error).message);
    }
    setBusy(false);
  };
  const names = found ? found.skills.filter((s) => picked.has(s.name)).map((s) => s.name) : [];
  const install = () =>
    guarded(async () => {
      const r = await api.importSkills(found!.from, names, replace);
      if (r.skipped.length) setError(`Not imported: ${r.skipped.map((s) => `${s.name} (${s.reason})`).join(", ")}.`);
      setFound(undefined);
      setSource("");
      return r;
    }, `Imported ${names.length} skill${names.length === 1 ? "" : "s"} from ${found!.repo}.`);
  const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
  return (
    <div className="set-card">
      <form className="inline-form wrap" onSubmit={(e) => (e.preventDefault(), void find())}>
        <strong>Import from GitHub</strong>
        <input className="text-input mono" placeholder="owner/repo, owner/repo/skills/name, or a github.com link" value={source} onChange={(e) => setSource(e.target.value)} />
        <button className="btn small primary" disabled={!source.trim() || busy}>
          {busy ? "Looking…" : "Find skills"}
        </button>
      </form>
      {error && <p className="note error">{error}</p>}
      {found && found.skills.length > 0 && (
        <>
          <p className="field-help">
            {found.skills.length} skill{found.skills.length === 1 ? "" : "s"} in {found.repo} ({found.ref}). Each comes with its files: references, scripts and templates.
          </p>
          <div className="set-list">
            {found.skills.map((s) => (
              <label key={s.name} className="set-card set-card-head import-skill">
                <input type="checkbox" checked={picked.has(s.name)} onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(s.name); else n.delete(s.name); return n; })} />
                <strong>{s.name}</strong>
                <span className="muted ellipsis">
                  {s.installed === "same" ? "installed: updates it · " : s.installed === "other" ? "you have a different one with this name · " : ""}
                  {s.files} files, {size(s.bytes)} · {s.description}
                </span>
              </label>
            ))}
          </div>
          <div className="inline-form wrap">
            {found.skills.some((s) => s.installed === "other" && picked.has(s.name)) && (
              <label className="muted">
                <input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /> Replace my skills of the same name
              </label>
            )}
            <span className="spacer" />
            <button className="btn small" type="button" onClick={() => setPicked(new Set(picked.size === found.skills.length ? [] : found.skills.map((s) => s.name)))}>
              {picked.size === found.skills.length ? "None" : "All"}
            </button>
            <button className="btn small primary" type="button" disabled={!names.length} onClick={() => void install()}>
              Import {names.length}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

function McpServer({ name, m, status, secure, save, onTest }: { name: string; m: any; status?: string; secure: boolean; save: (p: Record<string, unknown>, done?: string) => Promise<void>; onTest: () => void }) {
  const isUrl = "url" in m;
  const [target, setTarget] = useState(isUrl ? m.url : [m.command, ...(m.args ?? [])].join(" "));
  const [vars, setVars] = useState(kv(isUrl ? m.headers : m.env));
  const [confirm, setConfirm] = useState(false);
  return (
    <div className="set-card">
      <div className="set-card-head">
        <Toggle label={`${name} on`} on={!m.disabled} onChange={(v) => save({ mcpServers: { [name]: { disabled: v ? null : true } } })} />
        <strong>{name}</strong>
        <span className="muted">{status ?? (m.disabled ? "off" : "")}</span>
        <span className="spacer" />
        <button className="btn small" onClick={onTest} disabled={m.disabled}>
          Test
        </button>
        {confirm ? (
          <span className="confirm">
            <button className="btn small danger" onClick={() => save({ mcpServers: { [name]: null } }, `Removed ${name}.`)}>
              Remove
            </button>
            <button className="btn small" onClick={() => setConfirm(false)}>
              Keep
            </button>
          </span>
        ) : (
          <button className="btn small" onClick={() => setConfirm(true)}>
            Remove
          </button>
        )}
      </div>
      <input className="text-input mono" value={target} onChange={(e) => setTarget(e.target.value)} />
      <textarea className="text-input mono" rows={2} value={vars} onChange={(e) => setVars(e.target.value)} placeholder={isUrl ? "Headers, one per line: Authorization=Bearer …" : "Environment, one per line: TOKEN=…"} spellCheck={false} />
      {!secure && <p className="field-help">Values shown as •••• are kept; new secret values need HTTPS or this computer.</p>}
      <button
        className="btn small primary"
        onClick={() => {
          const t = target.trim();
          const values = parseKv(vars);
          const cfg = isUrl ? { url: t, headers: values } : { command: t.split(/\s+/)[0], args: t.split(/\s+/).slice(1), env: values };
          // The server replaces the whole list of values (ones shown as •••• keep what they were).
          void save({ mcpServers: { [name]: cfg } }, `Saved ${name}.`);
        }}
      >
        Save
      </button>
    </div>
  );
}
