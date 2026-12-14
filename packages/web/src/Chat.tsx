import { memo, useEffect, useRef, useState, type KeyboardEvent } from "react";
import Markdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import type { PermissionMode, ThinkingLevel } from "@athena/core";
import { Menu } from "./Menu.tsx";
import type { PendingQuestion } from "@athena/server";
import type { Block } from "./chat.ts";
import { describeTool, summarizeActivity } from "./describe.ts";
import { AthenaMark, AttachIcon, ChevronIcon, CloseIcon, MemoryIcon, PageIcon, SendIcon, StopIcon } from "./icons.tsx";
import { RefreshModels } from "./models.tsx";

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

/** How much of a long conversation shows at first; "Show earlier" brings the rest, a little at a time. */
const SHOWN = 150;

export function Thread({ blocks, sessionId, onOpenPage }: { blocks: Block[]; sessionId: string; onOpenPage: (page: { url: string; title: string }) => void }) {
  const [shown, setShown] = useState(SHOWN);
  const items = group(blocks);
  const start = Math.max(0, items.length - shown);
  // The avatar appears once at the start of each of Athena's replies.
  let previousWasAthena = false;
  const rows = items.map((item, index) => {
    // Text that leads straight into tool work is narration ("I'll look at greet.py first"); the rest is an answer.
    const next = items[index + 1];
    const narration = item.kind === "block" && item.block.k === "assistant" && next?.kind === "activity";
    const isUser = item.kind === "block" && item.block.k === "user";
    const isNote = item.kind === "block" && item.block.k === "note";
    const showAvatar = !isUser && !isNote && !previousWasAthena;
    previousWasAthena = !isUser && !isNote ? true : isUser ? false : previousWasAthena;
    if (index < start) return null;
    return <ThreadItem key={item.kind === "activity" ? item.id : item.block.id} item={item} avatar={showAvatar} narration={narration} sessionId={sessionId} onOpenPage={onOpenPage} />;
  });
  return (
    <div className="thread">
      {start > 0 && (
        <button className="btn show-earlier" onClick={() => setShown((n) => n + SHOWN * 2)}>
          Show earlier ({start} more)
        </button>
      )}
      {rows}
    </div>
  );
}

interface ItemProps {
  item: Item;
  avatar: boolean;
  narration: boolean;
  sessionId: string;
  onOpenPage: (page: { url: string; title: string }) => void;
}

/** The same item: the same block, or an activity of the same entries (blocks are never changed in place). */
function sameItem(a: Item, b: Item): boolean {
  if (a.kind === "block" || b.kind === "block") return a.kind === b.kind && (a as { block: Block }).block === (b as { block: Block }).block;
  return a.entries.length === b.entries.length && a.entries.every((e, i) => e === b.entries[i]);
}

/**
 * One entry of the conversation. Drawn again only when it changed: as a reply streams in, the rest of a long
 * conversation (and its Markdown) stays as it is.
 */
const ThreadItem = memo(
  function ThreadItem({ item, avatar: showAvatar, narration, sessionId, onOpenPage }: ItemProps) {
    if (item.kind === "activity") {
      return (
        <Row avatar={showAvatar}>
          <Activity entries={item.entries} />
        </Row>
      );
    }
    const b = item.block;
    switch (b.k) {
      case "plan":
        return (
          <Row avatar={showAvatar}>
            <PlanCard steps={b.steps} />
          </Row>
        );
      case "page": {
        const url = `/api/sessions/${sessionId}/page?path=${encodeURIComponent(b.path)}`;
        return (
          <Row avatar={showAvatar}>
            <button className="page-card" onClick={() => onOpenPage({ url, title: b.title })}>
              <span className="page-card-icon">
                <PageIcon />
              </span>
              <span className="page-card-text">
                <span className="page-card-title">{b.title}</span>
                <span className="page-card-sub">{b.path} · open</span>
              </span>
            </button>
          </Row>
        );
      }
      case "memory":
        return (
          <Row avatar={showAvatar}>
            <a className="memory-line" href="/memory" onClick={(e) => (e.preventDefault(), history.pushState(null, "", "/memory"), dispatchEvent(new PopStateEvent("popstate")))}>
              <MemoryIcon />
              <span>{b.text}</span>
            </a>
          </Row>
        );
      case "files":
        return (
          <Row avatar={showAvatar}>
            <FileCards sessionId={sessionId} files={b.files} />
          </Row>
        );
      case "looked":
        return (
          <Row avatar={showAvatar}>
            <div className="msg-looked">
              <div className="looked-label">{b.text}</div>
              <div className="looked-images">
                {b.images.map((im, i) => (
                  <a key={i} href={im.src} target="_blank" rel="noreferrer" title="Open full size">
                    <img src={im.src} alt={b.text} loading="lazy" />
                  </a>
                ))}
              </div>
            </div>
          </Row>
        );
      case "user":
        return (
          <div className="msg-user">
            {b.images && (
              <div className="msg-images">
                {b.images.map((im, i) => (
                  <a key={i} href={im.src} target="_blank" rel="noreferrer" title={im.name}>
                    <img src={im.src} alt={im.name ?? "Attached image"} loading="lazy" />
                  </a>
                ))}
              </div>
            )}
            {b.text}
          </div>
        );
      case "assistant":
        return (
          <Row avatar={showAvatar}>
            {b.collapsed ? (
              <Collapsed text={b.text} />
            ) : (
              <div className={`msg-assistant ${narration ? "narration" : "bubble-athena"}`}>
                <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}>
                  {b.text}
                </Markdown>
              </div>
            )}
          </Row>
        );
      case "thinking":
        return null; // always part of an activity
      case "note":
        return (
          <div className={`note ${b.tone === "error" ? "error" : ""}`}>
            {b.text}
          </div>
        );
    }
  },
  (a, b) => a.avatar === b.avatar && a.narration === b.narration && a.sessionId === b.sessionId && a.onOpenPage === b.onOpenPage && sameItem(a.item, b.item),
);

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
  if (running)
    label = (
      <span className="shimmer">
        {describeTool(running.name, running.args).doing}…{running.progress && <span className="progress-text"> {running.progress}</span>}
      </span>
    );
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

const FILE_LABEL: Record<string, string> = { docx: "DOC", xlsx: "XLS", pptx: "PPT", pdf: "PDF", csv: "CSV" };
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|svg)$/i;
const OPENS_IN_BROWSER = /\.(pdf|png|jpe?g|gif|webp)$/i;
const size = (n?: number) => (n === undefined ? "" : n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** Documents and images a turn made, with open and download links. */
function FileCards({ sessionId, files }: { sessionId: string; files: { path: string; bytes?: number }[] }) {
  const url = (p: string, download = false) => `/api/sessions/${sessionId}/file?path=${encodeURIComponent(p)}${download ? "&download=1" : ""}`;
  return (
    <div className="file-cards">
      {files.map((f) => {
        const name = f.path.split("/").pop() ?? f.path;
        const ext = name.split(".").pop()?.toLowerCase() ?? "";
        const image = IMAGE_EXT.test(name) && ext !== "svg";
        return (
          <div key={f.path} className="file-card" title={f.path}>
            {image ? (
              <a className="file-thumb" href={url(f.path)} target="_blank" rel="noreferrer">
                <img src={url(f.path)} alt={name} loading="lazy" />
              </a>
            ) : (
              <span className="file-badge" data-kind={ext}>
                {FILE_LABEL[ext] ?? ext.toUpperCase()}
              </span>
            )}
            <span className="file-info">
              <span className="file-name">{name}</span>
              <span className="file-meta">
                {f.path.includes("/") ? `${f.path.slice(0, f.path.lastIndexOf("/"))} · ` : ""}
                {size(f.bytes)}
              </span>
            </span>
            <span className="file-actions">
              {OPENS_IN_BROWSER.test(name) && (
                <a className="btn small" href={url(f.path)} target="_blank" rel="noreferrer">
                  Open
                </a>
              )}
              <a className="btn small primary" href={url(f.path, true)} download={name}>
                Download
              </a>
            </span>
          </div>
        );
      })}
    </div>
  );
}

export interface ComposerSettings {
  model: string;
  thinking?: ThinkingLevel;
  contextWindow: number;
  maxContextWindow?: number;
  supportsThinking?: boolean;
  /** The thinking levels the model's engine reported for it, lowest first; undefined until it has. */
  thinkingLevels?: string[];
  /** False when the model can't see images. */
  supportsVision?: boolean;
}

/** An image picked for the next message: what is sent, plus a preview. */
export interface Attachment {
  mediaType: string;
  data: string;
  name: string;
  preview: string;
}

const MAX_SIDE = 1568;
const MAX_ATTACH = 6;

/** Shrink big images before sending: models see at most ~1.5k pixels a side anyway. */
async function prepare(file: File): Promise<Attachment> {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, MAX_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
    const keep = scale === 1 && file.size <= 2 * 1024 * 1024 && (file.type === "image/png" || file.type === "image/jpeg");
    let blob: Blob = file;
    if (!keep) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
      const type = file.type === "image/jpeg" ? "image/jpeg" : "image/png";
      blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("Couldn't read that image."))), type, 0.88));
      if (blob.size > 3 * 1024 * 1024) {
        blob = await new Promise<Blob>((res, rej) => canvas.toBlob((b) => (b ? res(b) : rej(new Error("Couldn't read that image."))), "image/jpeg", 0.85));
      }
    }
    const data = await new Promise<string>((res) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result).replace(/^data:[^,]*,/, ""));
      r.readAsDataURL(blob);
    });
    return { mediaType: blob.type, data, name: file.name || "pasted image", preview: `data:${blob.type};base64,${data}` };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** A thinking level as the menu shows it: the model's default, or the level by the name its engine reported. */
const thinkLabel = (v: string) => (v === "default" ? "Model default" : v);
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
  onSend: (text: string, images: Attachment[]) => void;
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
  const [attached, setAttached] = useState<Attachment[]>([]);
  const [attachError, setAttachError] = useState("");
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const noVision = settings?.supportsVision === false;
  const addFiles = async (files: File[]) => {
    const images = files.filter((f) => f.type.startsWith("image/"));
    if (!images.length) return;
    if (noVision) return setAttachError(`${shortModel(settings!.model)} can't see images. Pick a model that can.`);
    setAttachError("");
    const room = MAX_ATTACH - attached.length;
    if (images.length > room) setAttachError(`At most ${MAX_ATTACH} images per message.`);
    try {
      const ready = await Promise.all(images.slice(0, Math.max(0, room)).map(prepare));
      setAttached((a) => [...a, ...ready].slice(0, MAX_ATTACH));
    } catch (e) {
      setAttachError((e as Error).message || "Couldn't read that image.");
    }
  };
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`;
  }, [text]);
  const send = () => {
    const t = text.trim();
    if ((!t && !attached.length) || busy) return;
    onSend(t, attached);
    setText("");
    setAttached([]);
    setAttachError("");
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
    <div
      className={`composer ${busy ? "busy" : ""} ${dragging ? "dragging" : ""}`}
      onDragOver={(e) => {
        if ([...e.dataTransfer.items].some((i) => i.kind === "file")) {
          e.preventDefault();
          setDragging(true);
        }
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void addFiles([...e.dataTransfer.files]);
      }}
    >
      {attached.length > 0 && (
        <div className="attachments">
          {attached.map((a, i) => (
            <div key={i} className="attachment" title={a.name}>
              <img src={a.preview} alt={a.name} />
              <button type="button" aria-label={`Remove ${a.name}`} onClick={() => setAttached((x) => x.filter((_, j) => j !== i))}>
                <CloseIcon />
              </button>
            </div>
          ))}
        </div>
      )}
      {attachError && <div className="attach-error">{attachError}</div>}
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
        onPaste={(e) => {
          const files = [...e.clipboardData.files];
          if (files.some((f) => f.type.startsWith("image/"))) {
            e.preventDefault();
            void addFiles(files);
          }
        }}
        aria-label="Message"
      />
      <div className="composer-row">
        <div className="controls">
          <button
            type="button"
            className="icon-chip"
            aria-label="Attach images"
            title={noVision ? "This model can't see images" : "Attach images (or paste / drop them)"}
            disabled={disabled || noVision}
            onClick={() => picker.current?.click()}
          >
            <AttachIcon />
          </button>
          <input
            ref={picker}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            hidden
            onChange={(e) => {
              void addFiles([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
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
                footer={() => <RefreshModels />}
              />
              <Menu
                id="thinking-menu"
                label="Thinking"
                title={settings.supportsThinking === false ? "This model doesn't think" : "How much the model thinks before answering"}
                className="chip-menu"
                value={thinkValue}
                onChange={(v) => onSettings({ thinking: v === "default" ? null : (v as ThinkingLevel) })}
                // The model's default, and exactly the levels its engine reported for it, as it named them.
                options={["default", ...(settings.thinkingLevels ?? [])].map((v) => ({
                  value: v,
                  label: thinkLabel(v),
                  hint: v === "default" ? "let the model decide" : undefined,
                }))}
                footer={() =>
                  settings.supportsThinking !== false && !settings.thinkingLevels?.length ? (
                    <div className="menu-custom">
                      <span className="muted menu-note">The model's own levels show here once it has run.</span>
                    </div>
                  ) : null
                }
                trigger={<span className={`chip ${settings.supportsThinking === false ? "muted-chip" : ""}`}>Thinking: {thinkLabel(thinkValue)}</span>}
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
          <button className="round-btn" onClick={send} disabled={!text.trim() && !attached.length} aria-label="Send" title="Send (Enter)">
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

/** A page beside the conversation, in a sandboxed frame: its scripts can't reach Athena or the network; links open in a new tab. */
export function PagePanel({ page, onClose }: { page: { url: string; title: string }; onClose: () => void }) {
  return (
    <>
      <div className="scrim page-scrim" onClick={onClose} />
      <aside className="page-panel" aria-label={page.title}>
        <div className="card-head">
          <h2 title={page.title}>{page.title}</h2>
          <a className="btn small" href={page.url} target="_blank" rel="noreferrer">
            New tab
          </a>
          <button className="btn small" onClick={onClose}>
            Close
          </button>
        </div>
        <iframe title={page.title} src={page.url} sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" />
      </aside>
    </>
  );
}

function PlanCard({ steps }: { steps: { text: string; status: "pending" | "in_progress" | "done" }[] }) {
  const done = steps.filter((s) => s.status === "done").length;
  return (
    <section className="plan-card" aria-label="Plan">
      <div className="plan-card-head">
        <strong>Plan</strong>
        <span className="plan-progress">
          {done} of {steps.length} done
        </span>
      </div>
      <div className="plan-bar">
        <span style={{ width: `${(done / Math.max(1, steps.length)) * 100}%` }} />
      </div>
      <ol>
        {steps.map((s, i) => (
          <li key={i} className={s.status}>
            <span className="plan-mark">{s.status === "done" ? "✓" : s.status === "in_progress" ? "" : i + 1}</span>
            <span>{s.text}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}

/** An answer that became a page: its opening here, all of it in the page (and here on request). */
function Collapsed({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  const first = text.trim().split(/\n\s*\n/).find((p) => p.trim() && !/^\s*(#|[-*]|\d+[.)]|\|)/.test(p)) ?? text.trim().split("\n")[0]!;
  return (
    <div className="msg-assistant bubble-athena collapsed-answer">
      <Markdown remarkPlugins={[remarkGfm]} rehypePlugins={[[rehypeHighlight, { detect: false, ignoreMissing: true }]]}>
        {open ? text : first}
      </Markdown>
      <button className="link-btn" onClick={() => setOpen(!open)}>
        {open ? "Show less" : "The full answer is in the page below · show it here"}
      </button>
    </div>
  );
}
