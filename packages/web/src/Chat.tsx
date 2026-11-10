import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import Markdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import type { PermissionMode, ThinkingLevel } from "@athena/core";
import { Menu } from "./Menu.tsx";
import type { PendingQuestion } from "@athena/server";
import type { Block } from "./chat.ts";
import { describeTool, summarizeActivity } from "./describe.ts";
import { AthenaMark, ChevronIcon, SendIcon, StopIcon } from "./icons.tsx";

export const MODES: PermissionMode[] = ["ask", "auto-edit", "full-auto", "plan"];
export const MODE_LABEL: Record<PermissionMode, string> = {
  ask: "Ask before edits",
  "auto-edit": "Auto-accept edits",
  "full-auto": "Full auto",
  plan: "Plan first",
};

type Tool = Extract<Block, { k: "tool" }>;
type Thought = Extract<Block, { k: "thinking" }>;
type Entry = Tool | Thought;
type Item = { kind: "block"; block: Block } | { kind: "activity"; id: string; entries: Entry[] };

/** Runs of thinking and tool calls become one activity line; everything else stays as it is. */
function group(blocks: Block[]): Item[] {
  const out: Item[] = [];
  for (const b of blocks) {
    const last = out.at(-1);
    if (b.k === "tool" || b.k === "thinking") {
      if (last?.kind === "activity") last.entries.push(b);
      else out.push({ kind: "activity", id: `a-${b.id}`, entries: [b] });
    } else out.push({ kind: "block", block: b });
  }
  return out;
}

export function Thread({ blocks }: { blocks: Block[] }) {
  const items = group(blocks);
  // The avatar appears once at the start of each of Athena's replies.
  let previousWasAthena = false;
  return (
    <div className="thread">
      {items.map((item, index) => {
        // Text that leads straight into tool work is narration ("I'll look at greet.py first"); the rest is an answer.
        const next = items[index + 1];
        const narration = item.kind === "block" && item.block.k === "assistant" && next?.kind === "activity";
        const isUser = item.kind === "block" && item.block.k === "user";
        const isNote = item.kind === "block" && item.block.k === "note";
        const showAvatar = !isUser && !isNote && !previousWasAthena;
        previousWasAthena = !isUser && !isNote ? true : isUser ? false : previousWasAthena;
        if (item.kind === "activity") {
          return (
            <Row key={item.id} avatar={showAvatar}>
              <Activity entries={item.entries} />
            </Row>
          );
        }
        const b = item.block;
        switch (b.k) {
          case "user":
            return (
              <div key={b.id} className="msg-user">
                {b.text}
              </div>
            );
          case "assistant":
            return (
              <Row key={b.id} avatar={showAvatar}>
                <div className={`msg-assistant ${narration ? "narration" : "bubble-athena"}`}>
                  <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}>
                    {b.text}
                  </Markdown>
                </div>
              </Row>
            );
          case "thinking":
            return null; // always part of an activity
          case "note":
            return (
              <div key={b.id} className={`note ${b.tone === "error" ? "error" : ""}`}>
                {b.text}
              </div>
            );
        }
      })}
    </div>
  );
}

function Row({ avatar, children }: { avatar: boolean; children: React.ReactNode }) {
  return (
    <div className="row-athena">
      <div className="avatar-slot">{avatar && <span className="avatar"><AthenaMark /></span>}</div>
      <div className="row-body">{children}</div>
    </div>
  );
}

function Activity({ entries }: { entries: Entry[] }) {
  const [open, setOpen] = useState(false);
  const tools = entries.filter((e): e is Tool => e.k === "tool");
  const running = tools.find((t) => t.running);
  const thinkingNow = entries.at(-1)?.k === "thinking" && (entries.at(-1) as Thought).live;
  const failed = tools.filter((t) => t.error).length;
  let label: React.ReactNode;
  if (running) label = <span className="shimmer">{describeTool(running.name, running.args).doing}…</span>;
  else if (thinkingNow) label = <span className="shimmer">Thinking…</span>;
  else label = <span>{tools.length ? summarizeActivity(tools) : "Thought it through"}</span>;
  return (
    <div className={`activity ${open ? "open" : ""}`}>
      <button className="disclosure" onClick={() => setOpen(!open)} aria-expanded={open}>
        <ChevronIcon open={open} />
        {label}
        {failed > 0 && !running && <span className="badge-error">{failed === 1 ? "1 problem" : `${failed} problems`}</span>}
      </button>
      {open && (
        <ol className="steps-detail">
          {entries.map((e) => (e.k === "tool" ? <Step key={e.id} tool={e} /> : <ThoughtStep key={e.id} text={e.text} />))}
        </ol>
      )}
    </div>
  );
}

function ThoughtStep({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button className="step" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span className="step-dot thought" />
        <span className="step-label muted">Thought it through</span>
      </button>
      {open && <p className="thinking-text">{text}</p>}
    </li>
  );
}

function Step({ tool }: { tool: Tool }) {
  const [open, setOpen] = useState(false);
  const d = describeTool(tool.name, tool.args);
  return (
    <li className={tool.error ? "error" : ""}>
      <button className="step" onClick={() => setOpen(!open)} disabled={!tool.result} aria-expanded={open}>
        <span className={`step-dot ${tool.running ? "running" : tool.error ? "error" : ""}`} />
        <span className="step-label">{d.done}</span>
        {d.detail && <code className="step-detail">{d.detail}</code>}
      </button>
      {open && tool.result && <pre className="step-output">{tool.result}</pre>}
    </li>
  );
}

export function Question({
  q,
  onAnswer,
  onPlan,
}: {
  q: PendingQuestion;
  onAnswer: (allow: boolean) => void;
  onPlan: (approved: boolean, feedback?: string) => void;
}) {
  const [feedback, setFeedback] = useState("");
  if (q.type === "ask") {
    const d = describeTool(q.request.tool, { command: q.request.summary, path: q.request.summary.replace(/^\w+ /, "") });
    return (
      <div className="question" role="alertdialog" aria-label="Permission needed">
        <div className="question-head">
          <span className="avatar small">
            <AthenaMark />
          </span>
          <strong>Athena would like to {d.ask}</strong>
        </div>
        {q.request.tool === "bash" && <code className="question-code">{q.request.summary}</code>}
        <p className="muted">{q.request.reason}</p>
        <div className="actions">
          <button className="btn gold" onClick={() => onAnswer(true)} autoFocus>
            Allow
          </button>
          <button className="btn" onClick={() => onAnswer(false)}>
            Don't allow
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="question plan" role="alertdialog" aria-label="Plan">
      <div className="question-head">
        <span className="avatar small">
          <AthenaMark />
        </span>
        <strong>Here's the plan: {q.plan.summary}</strong>
      </div>
      <ol className="plan-list">
        {q.plan.steps.map((s, i) => (
          <li key={i}>{s}</li>
        ))}
      </ol>
      <div className="actions">
        <button className="btn primary" onClick={() => onPlan(true)}>
          Go ahead
        </button>
        <input
          id="plan-feedback"
          placeholder="Or say what to change…"
          value={feedback}
          onChange={(e) => setFeedback(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && feedback.trim() && onPlan(false, feedback.trim())}
        />
        <button className="btn" onClick={() => onPlan(false, feedback.trim() || undefined)}>
          {feedback.trim() ? "Send changes" : "Not this"}
        </button>
      </div>
    </div>
  );
}

export interface ComposerSettings {
  model: string;
  thinking?: ThinkingLevel;
  contextWindow: number;
  maxContextWindow?: number;
  supportsThinking?: boolean;
}

const THINK_LABEL: Record<ThinkingLevel | "default", string> = { default: "Model default", off: "Off", low: "Low", medium: "Medium", high: "High" };
const shortModel = (m: string) => m.replace(/^[^:]+:/, "").replace(/^hf\.co\/[^/]+\//, "");
const k = (n: number) => (n >= 1024 ? `${Math.round(n / 1024)}k` : String(n));

export function Composer({
  busy,
  mode,
  onSend,
  onStop,
  onMode,
  settings,
  models,
  onSettings,
  pending,
  disabled,
  autoFocus,
}: {
  busy: boolean;
  mode: PermissionMode;
  onSend: (text: string) => void;
  onStop: () => void;
  onMode: (m: PermissionMode) => void;
  settings?: ComposerSettings;
  models: string[];
  onSettings: (update: { model?: string; thinking?: ThinkingLevel | null; contextWindow?: number }) => void;
  /** A settings change is waiting for the running reply to finish. */
  pending?: boolean;
  disabled?: boolean;
  autoFocus?: boolean;
}) {
  const [text, setText] = useState("");
  const [customCtx, setCustomCtx] = useState("");
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);
  const send = () => {
    const t = text.trim();
    if (!t || busy) return;
    onSend(t);
    setText("");
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === "Tab" && e.shiftKey) {
      e.preventDefault();
      onMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length]!);
    } else if (e.key === "Escape" && busy) {
      e.preventDefault();
      onStop();
    }
  };

  const max = settings?.maxContextWindow;
  const sizes = [8192, 16384, 32768, 65536, 131072, 262144].filter((n) => !max || n <= max);
  if (settings && !sizes.includes(settings.contextWindow)) sizes.push(settings.contextWindow);
  sizes.sort((a, b) => a - b);
  const modelList = settings && !models.includes(settings.model) ? [settings.model, ...models] : models;
  const thinkValue = settings?.thinking ?? "default";

  return (
    <div className={`composer ${busy ? "busy" : ""}`}>
      <textarea
        id="composer"
        ref={ref}
        rows={1}
        value={text}
        disabled={disabled}
        autoFocus={autoFocus}
        placeholder={busy ? "Athena is working…" : "Ask Athena anything"}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={onKey}
        aria-label="Message"
      />
      <div className="composer-row">
        <div className="controls">
          <Menu
            id="mode-menu"
            label="Permission mode"
            title="Permission mode (Shift+Tab switches)"
            className="chip-menu"
            value={mode}
            onChange={onMode}
            options={MODES.map((m) => ({ value: m, label: MODE_LABEL[m], hint: MODE_HINT[m] }))}
            trigger={
              <span className="chip" data-mode={mode}>
                <span className="mode-dot" />
                {MODE_LABEL[mode]}
              </span>
            }
          />
          {settings && (
            <>
              <Menu
                id="model-menu"
                label="Model"
                title="Model for this conversation"
                className="chip-menu"
                value={settings.model}
                onChange={(m) => onSettings({ model: m })}
                options={modelList.map((m) => ({ value: m, label: shortModel(m), hint: m.split(":")[0] }))}
                trigger={<span className="chip">{shortModel(settings.model)}</span>}
              />
              <Menu
                id="thinking-menu"
                label="Thinking"
                title={settings.supportsThinking === false ? "This model doesn't think" : "How much the model thinks before answering"}
                className="chip-menu"
                value={thinkValue}
                onChange={(v) => onSettings({ thinking: v === "default" ? null : (v as ThinkingLevel) })}
                options={(["default", "off", "low", "medium", "high"] as const).map((v) => ({
                  value: v,
                  label: THINK_LABEL[v],
                  disabled: settings.supportsThinking === false && v !== "default",
                  hint: v === "default" ? "let the model decide" : undefined,
                }))}
                trigger={<span className={`chip ${settings.supportsThinking === false ? "muted-chip" : ""}`}>Thinking: {THINK_LABEL[thinkValue]}</span>}
              />
              <Menu
                id="context-menu"
                label="Context window"
                title={`Context window${max ? ` (this model takes up to ${k(max)})` : ""}`}
                className="chip-menu"
                value={String(settings.contextWindow)}
                onChange={(v) => onSettings({ contextWindow: Number(v) })}
                options={sizes.map((n) => ({ value: String(n), label: `${k(n)} tokens`, hint: n === max ? "the model's maximum" : undefined }))}
                trigger={<span className="chip">{k(settings.contextWindow)} context</span>}
                footer={(close) => (
                  <form
                    className="menu-custom"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const n = Math.round(Number(customCtx.replace(/k$/i, "")) * (/k$/i.test(customCtx) ? 1024 : 1));
                      if (n >= 2048 && (!max || n <= max)) {
                        onSettings({ contextWindow: n });
                        setCustomCtx("");
                        close();
                      }
                    }}
                  >
                    <input id="custom-context" inputMode="numeric" placeholder={`Custom, e.g. 48k${max ? ` (max ${k(max)})` : ""}`} value={customCtx} onChange={(e) => setCustomCtx(e.target.value)} />
                    <button className="btn small" type="submit">
                      Set
                    </button>
                  </form>
                )}
              />
            </>
          )}
          {pending && <span className="pending-note">applies after this reply</span>}
        </div>
        {busy ? (
          <button className="round-btn stop" onClick={onStop} aria-label="Stop" title="Stop (Esc)">
            <StopIcon />
          </button>
        ) : (
          <button className="round-btn" onClick={send} disabled={!text.trim()} aria-label="Send" title="Send (Enter)">
            <SendIcon />
          </button>
        )}
      </div>
    </div>
  );
}

const MODE_HINT: Record<PermissionMode, string> = {
  ask: "asks before changing files or running commands",
  "auto-edit": "edits files freely, asks before commands",
  "full-auto": "runs everything except risky actions",
  plan: "looks around, then proposes a plan",
};
