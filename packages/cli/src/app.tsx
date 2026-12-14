// The interactive terminal app. Finished output goes into the terminal's own
// scrollback (Static); the bottom of the screen holds what's live: streaming
// text, running tools, a question waiting for an answer, the input box and the
// status line.

import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { MODE_LABELS, PERMISSION_MODES, type AgentEvent, type PermissionMode, type PlanStep } from "@athena/core";
import type { AthenaClient, ClientMessage, PendingQuestion, ServerMessage, SessionDetail, SessionStream } from "@athena/server";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { configCommand } from "./config-command.ts";
import { renderMarkdown } from "./markdown.ts";

const IMAGE_TYPE: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
import { modeColor, theme } from "./theme.ts";

type Item =
  | { id: number; kind: "banner"; lines: string[] }
  | { id: number; kind: "user"; text: string }
  | { id: number; kind: "assistant"; text: string }
  | { id: number; kind: "thinking"; text: string }
  | { id: number; kind: "tool"; name: string; preview: string; result: string; more: number; error: boolean }
  | { id: number; kind: "plan"; steps: PlanStep[] }
  | { id: number; kind: "info"; text: string; tone?: "error" | "ok" | "dim" };

type ItemInput = Item extends infer T ? (T extends Item ? Omit<T, "id"> : never) : never;

export interface AppProps {
  client: AthenaClient;
  session: SessionDetail;
  resumed: boolean;
  initialPrompt?: string;
  /** Started with athena rc: drivable from the website while this terminal is open. */
  remoteControl?: boolean;
}

const HELP = [
  "Enter sends · end a line with \\ for a new line · ↑/↓ history",
  "Shift+Tab cycles the permission mode · Esc stops a turn · Ctrl+O shows thinking · Ctrl+C twice quits",
  "/model [name]  /think [level|default]  /ctx [size, e.g. 64k]",
  "/image <file> [message] attaches a picture (paste a path or drag the file in)",
  "/config [key] [value] changes settings · /settings shows the settings page link",
  "/rc turns on remote control (drive this conversation from your phone or the website) · /rc off",
  "/mode [name]  /undo  /clear  /help  /exit",
];

let nextId = 1;

export function App({ client, session: initial, resumed, initialPrompt, remoteControl }: AppProps) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const width = stdout.columns || 100;

  const [session, setSession] = useState(initial);
  const [items, setItems] = useState<Item[]>(() => [
    {
      id: nextId++,
      kind: "banner",
      lines: [
        `${initial.model} · ${initial.tier} model (${initial.tierWhy}) · ${Math.round(initial.contextWindow / 1024)}k context`,
        `${initial.workspace}`,
        `${resumed ? "Continuing" : "New conversation"} ${initial.id.slice(0, 8)}${resumed && initial.title ? ` · ${initial.title}` : ""}`,
        ...initial.mcp.map((m) => (m.ok ? `MCP ${m.name}: ${m.tools} tools` : `MCP ${m.name} didn't connect: ${m.error}`)),
      ],
    },
  ]);
  const [mode, setMode] = useState<PermissionMode>(initial.mode);
  const [conv, setConv] = useState({ model: initial.model, thinking: initial.thinking as string | undefined, contextWindow: initial.contextWindow, max: initial.maxContextWindow, thinks: initial.supportsThinking, levels: initial.thinkingLevels, sees: initial.supportsVision });
  const [busy, setBusy] = useState(initial.busy);
  const [liveText, setLiveText] = useState("");
  const [thinking, setThinking] = useState("");
  const [showThinking, setShowThinking] = useState(false);
  const [running, setRunning] = useState<{ id: string; name: string; preview: string }[]>([]);
  const [helper, setHelper] = useState<{ description: string; kind: string; calls: number; current?: string } | undefined>();
  const [question, setQuestionState] = useState<PendingQuestion | undefined>(initial.pending[0]);
  // Keys read the question from a ref: a key pressed right as a question appears must answer it, not land in the editor.
  const questionRef = useRef<PendingQuestion | undefined>(initial.pending[0]);
  const setQuestion = useCallback((next: PendingQuestion | undefined | ((q: PendingQuestion | undefined) => PendingQuestion | undefined)) => {
    questionRef.current = typeof next === "function" ? next(questionRef.current) : next;
    setQuestionState(questionRef.current);
  }, []);
  const [contextUsed, setContextUsed] = useState(0);
  const [startedAt, setStartedAt] = useState(0);
  const [, setTick] = useState(0);
  // The input lives in a ref so keys arriving faster than the screen redraws are never lost.
  const editor = useRef({ value: "", cursor: 0, history: [] as string[], historyIdx: -1 });
  const [, redraw] = useState(0);
  const setEditor = (value: string, cursor = value.length) => {
    editor.current.value = value;
    editor.current.cursor = cursor;
    redraw((n) => n + 1);
  };
  const input = editor.current.value;
  const cursor = editor.current.cursor;
  const [ctrlC, setCtrlC] = useState(0);

  const stream = useRef<SessionStream | undefined>(undefined);
  // Messages sent before the live connection opens wait here.
  const outbox = useRef<ClientMessage[]>([]);
  // Remote control: this terminal's connection holds it; closing the terminal ends it.
  const rcRef = useRef(!!remoteControl);
  /** The last message typed here, so its echo from the server isn't shown twice. */
  const sentHere = useRef<string | undefined>(undefined);
  const [rc, setRc] = useState(!!remoteControl);
  const post = (msg: ClientMessage) => (stream.current ? stream.current.send(msg) : outbox.current.push(msg));
  const textRef = useRef("");
  const thinkingRef = useRef("");
  const lastThinking = useRef("");

  const add = useCallback((...more: ItemInput[]) => setItems((prev) => [...prev, ...more.map((m) => ({ ...m, id: nextId++ }) as Item)]), []);

  const flushText = useCallback(() => {
    if (thinkingRef.current) {
      lastThinking.current = thinkingRef.current;
      thinkingRef.current = "";
      setThinking("");
    }
    const t = textRef.current.trim();
    textRef.current = "";
    setLiveText("");
    if (t) add({ kind: "assistant", text: t });
  }, [add]);

  const onEvent = useCallback(
    (ev: AgentEvent) => {
      switch (ev.type) {
        case "text":
          textRef.current += ev.text;
          setLiveText(textRef.current);
          break;
        case "thinking":
          thinkingRef.current += ev.text;
          setThinking(thinkingRef.current);
          break;
        case "tool_start":
          flushText();
          setRunning((r) => [...r, { id: ev.call.id, name: ev.call.name, preview: preview(ev.call.args) }]);
          break;
        case "tool_end": {
          setRunning((r) => r.filter((x) => x.id !== ev.call.id));
          if (ev.call.name === "todo" || ev.call.name === "propose_plan") break; // the plan item shows these
          const lines = ev.result.content.split("\n");
          add({ kind: "tool", name: ev.call.name, preview: preview(ev.call.args), result: lines[0]!.slice(0, width - 8), more: lines.length - 1, error: !!ev.result.isError });
          break;
        }
        case "plan":
          add({ kind: "plan", steps: ev.steps });
          break;
        case "mode":
          add({ kind: "info", text: `${MODE_LABELS[ev.mode]}: ${ev.reason}`, tone: "dim" });
          break;
        case "notice":
          add({ kind: "info", text: ev.text, tone: "dim" });
          break;
        case "page":
          flushText();
          add({ kind: "info", text: `Report: ${ev.path} (open it in a browser, or in the web app)`, tone: "ok" });
          break;
        case "remembered":
          flushText();
          add({ kind: "info", text: `Remembered: ${ev.text}`, tone: "ok" });
          break;
        case "looked":
          // A terminal can't show the pictures: it says the model looked, and the web app shows them.
          flushText();
          add({ kind: "info", text: `Athena looked at ${ev.from === "run_page" || ev.from === "reminder" ? "what the page looks like" : ev.images.length === 1 ? "an image" : `${ev.images.length} images`} (the web app shows ${ev.images.length === 1 ? "it" : "them"})`, tone: "dim" });
          break;
        case "files":
          flushText();
          add({ kind: "info", text: `Files: ${ev.files.map((f) => `${f.path} (${f.bytes < 1024 ? `${f.bytes} B` : `${Math.round(f.bytes / 1024)} KB`})`).join(", ")}`, tone: "ok" });
          break;
        case "round_end":
          if (ev.usage?.inputTokens) setContextUsed(ev.usage.inputTokens + (ev.usage.outputTokens ?? 0));
          flushText();
          break;
        case "turn_end":
          flushText();
          setRunning([]);
          setHelper(undefined);
          setBusy(false);
          if (ev.reason === "aborted") add({ kind: "info", text: "Stopped.", tone: "dim" });
          if (ev.reason === "error") add({ kind: "info", text: `Error: ${ev.error}`, tone: "error" });
          break;
      }
    },
    [add, flushText, width],
  );

  const onMessage = useCallback(
    (msg: ServerMessage) => {
      switch (msg.type) {
        case "hello":
          setBusy(msg.session.busy);
          setMode(msg.session.mode);
          if (msg.pending[0]) setQuestion(msg.pending[0]);
          break;
        case "turn_start":
          setBusy(true);
          setStartedAt(Date.now());
          // Sent from the website (or another terminal): show it here too.
          // Only one reply runs at a time, so a start right after sending here is ours (custom commands arrive expanded).
          if (sentHere.current !== undefined) sentHere.current = undefined;
          else add({ kind: "user", text: `${msg.text}  (from the website)` });
          break;
        case "event":
          onEvent(msg.event);
          break;
        case "question":
          setQuestion(msg.question);
          break;
        case "question_closed":
          setQuestion((q) => (q?.id === msg.id ? undefined : q));
          break;
        case "deleted":
          setBusy(false);
          setQuestion(undefined);
          add({ kind: "info", text: "This conversation was deleted (from the website or another terminal). Start a new one with athena.", tone: "error" });
          setTimeout(exit, 100);
          break;
        case "mode":
          setMode(msg.mode);
          break;
        case "subagent": {
          const ev = msg.event;
          if (ev.type === "turn_end") setHelper(undefined);
          else
            setHelper((h) => ({
              description: msg.description,
              kind: msg.kind,
              calls: (h?.calls ?? 0) + (ev.type === "tool_end" ? 1 : 0),
              current: ev.type === "tool_start" ? `${ev.call.name}(${preview(ev.call.args)})` : h?.current,
            }));
          break;
        }
        case "settings": {
          const st = msg.settings;
          setConv({ model: st.model, thinking: st.thinking, contextWindow: st.contextWindow, max: st.maxContextWindow, thinks: st.supportsThinking, levels: st.thinkingLevels, sees: st.supportsVision });
          add({
            kind: "info",
            text: `${msg.pending ? "After this reply: " : ""}${st.model} · thinking ${st.thinking ?? "default"} · ${Math.round(st.contextWindow / 1024)}k context${st.tier ? ` · ${st.tier} model` : ""}`,
            tone: "dim",
          });
          break;
        }
        case "tool_progress":
          setRunning((r) => r.map((x) => (x.id === msg.id ? { ...x, preview: msg.text } : x)));
          break;
        case "error":
          sentHere.current = undefined;
          add({ kind: "info", text: msg.message, tone: "error" });
          break;
      }
    },
    [add, onEvent],
  );

  const connect = useCallback(
    async (id: string) => {
      stream.current?.close();
      stream.current = undefined;
      const s = await client.connect(id, onMessage);
      stream.current = s;
      if (rcRef.current) s.send({ type: "remote_control", on: true });
      for (const m of outbox.current.splice(0)) s.send(m);
      stream.current.onClose(() => add({ kind: "info", text: "Lost the connection to the Athena server.", tone: "error" }));
    },
    [client, onMessage, add],
  );

  /** Where to open this conversation from another device, with a QR code. */
  const showRemoteLink = useCallback(
    async (id: string) => {
      const { sessionLink } = await import("./remote.ts");
      const QRCode = (await import("qrcode")).default;
      const { url, onlyHere } = await sessionLink(id);
      add({
        kind: "info",
        text: `Remote control is on. Open this conversation on your phone or another computer:\n${url}\n${await QRCode.toString(url, { type: "terminal", small: true })}${onlyHere ? "That address works on this network. For anywhere, set server.publicOrigin to your website (/config server.publicOrigin https://…).\n" : ""}It ends when you close this terminal (or type /rc off).`,
        tone: "ok",
      });
    },
    [add],
  );
  useEffect(() => {
    if (remoteControl) void showRemoteLink(initial.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    void connect(initial.id).then(() => {
      if (initialPrompt) send(initialPrompt);
    });
    return () => stream.current?.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Elapsed-time ticker while a turn runs.
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((n) => n + 1), 500);
    return () => clearInterval(t);
  }, [busy]);

  // Images attached with /image wait here for the next message.
  const attached = useRef<{ mediaType: string; data: string; name: string }[]>([]);
  const send = (text: string) => {
    const images = attached.current.splice(0);
    const names = images.map((im) => `[image: ${im.name}]`).join(" ");
    add({ kind: "user", text: names ? `${names}${text ? `\n${text}` : ""}` : text });
    sentHere.current = text;
    post({ type: "prompt", text, ...(images.length ? { images } : {}) });
  };

  const changeMode = (m: PermissionMode) => {
    setMode(m);
    client.setMode(session.id, m).catch((e: Error) => add({ kind: "info", text: `Couldn't change the mode: ${e.message}`, tone: "error" }));
  };

  const runCommand = async (line: string): Promise<boolean> => {
    const [cmd, ...rest] = line.split(/\s+/);
    switch (cmd) {
      case "/exit":
      case "/quit":
        exit();
        return true;
      case "/config": {
        const r = await configCommand(client, rest.join(" "));
        add({ kind: "info", text: r.text, tone: r.tone });
        return true;
      }
      case "/rc":
      case "/remote-control": {
        const on = rest[0] !== "off";
        rcRef.current = on;
        setRc(on);
        post({ type: "remote_control", on });
        if (on) await showRemoteLink(session.id);
        else add({ kind: "info", text: "Remote control is off: the website can watch this conversation but not drive it.", tone: "dim" });
        return true;
      }
      case "/settings": {
        const s = await client.settings().catch(() => undefined);
        const origin = (s?.server?.server?.publicOrigin as string | undefined)?.replace(/\/$/, "") ?? client.baseUrl;
        add({ kind: "info", text: `Settings: ${origin}/settings\n(or change them here with /config)`, tone: "dim" });
        return true;
      }
      case "/help": {
        const custom = session.commands.length ? `\nCustom commands: ${session.commands.map((c) => `/${c.name} (${c.description})`).join(" · ")}` : "";
        add({ kind: "info", text: HELP.join("\n") + custom, tone: "dim" });
        return true;
      }
      case "/mode": {
        const want = rest[0] as PermissionMode | undefined;
        if (!want) add({ kind: "info", text: `Mode: ${MODE_LABELS[mode]}. Options: ${PERMISSION_MODES.join(", ")}`, tone: "dim" });
        else if (!PERMISSION_MODES.includes(want)) add({ kind: "info", text: `Unknown mode "${want}".`, tone: "error" });
        else changeMode(want);
        return true;
      }
      case "/model": {
        if (!rest[0]) {
          const list = await client.models().catch(() => ({ models: [] as string[] }));
          add({ kind: "info", text: `Model: ${conv.model}\nAvailable: ${list.models.join(", ") || "(none found)"}\nChange with /model <name>`, tone: "dim" });
          return true;
        }
        // "provider:model", or a bare name the server finds on the one engine that has it.
        await client.setSettings(session.id, { model: rest.join(" ") }).catch((e: Error) => add({ kind: "info", text: e.message, tone: "error" }));
        return true;
      }
      case "/think": {
        const v = rest[0];
        // Exactly the levels the model's engine reported for it, as it named them, and the model's default.
        const options = [...(conv.levels ?? []), "default"];
        if (!v) {
          const more = conv.thinks !== false && !conv.levels?.length ? " (the model's own levels show here once it has run)" : "";
          add({ kind: "info", text: `Thinking: ${conv.thinking ?? "default"}${conv.thinks === false ? " (this model doesn't think)" : ""}. Options: ${options.join(", ")}${more}`, tone: "dim" });
          return true;
        }
        if (!options.includes(v)) {
          add({ kind: "info", text: `Use /think ${options.join(", ")}.`, tone: "error" });
          return true;
        }
        await client.setSettings(session.id, { thinking: v === "default" ? null : v }).catch((e: Error) => add({ kind: "info", text: e.message, tone: "error" }));
        return true;
      }
      case "/ctx": {
        const v = rest[0];
        if (!v) {
          add({ kind: "info", text: `Context window: ${Math.round(conv.contextWindow / 1024)}k${conv.max ? ` (this model takes up to ${Math.round(conv.max / 1024)}k)` : ""}. Change with /ctx 64k`, tone: "dim" });
          return true;
        }
        const n = Math.round(parseFloat(v) * (/k$/i.test(v) ? 1024 : 1));
        if (!Number.isFinite(n) || n < 2048) {
          add({ kind: "info", text: "Give a size like /ctx 32k or /ctx 65536 (at least 2k).", tone: "error" });
          return true;
        }
        await client.setSettings(session.id, { contextWindow: n }).catch((e: Error) => add({ kind: "info", text: e.message, tone: "error" }));
        return true;
      }
      case "/undo": {
        if (busy) {
          add({ kind: "info", text: "Stop the turn first (Esc), then undo.", tone: "error" });
          return true;
        }
        const res = await client.undo(session.id).catch((e: Error) => ({ undone: false, error: e.message }));
        if ("error" in res) add({ kind: "info", text: `Undo failed: ${res.error}`, tone: "error" });
        else if (!res.undone) add({ kind: "info", text: "Nothing to undo in this conversation.", tone: "dim" });
        else {
          const parts = [`Undid the changes from request ${res.turn}.`];
          if (res.restored?.length) parts.push(`restored: ${res.restored.join(", ")}`);
          if (res.removed?.length) parts.push(`removed: ${res.removed.join(", ")}`);
          add({ kind: "info", text: parts.join("\n"), tone: "ok" });
        }
        return true;
      }
      case "/image": {
        const arg = rest.join(" ").trim();
        // A path may be quoted (terminals quote dragged-in files with spaces).
        const m = arg.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))\s*([\s\S]*)$/);
        if (!m) {
          add({ kind: "info", text: "Usage: /image <file> [message]. Without a message, the image goes with your next one.", tone: "dim" });
          return true;
        }
        if (conv.sees === false) {
          add({ kind: "info", text: `${conv.model} can't see images. Switch with /model to one that can.`, tone: "error" });
          return true;
        }
        const file = path.resolve(session.workspace, (m[1] ?? m[2] ?? m[3]!).replace(/^~(?=\/)/, os.homedir()));
        const type = IMAGE_TYPE[path.extname(file).toLowerCase()];
        if (!type) {
          add({ kind: "info", text: "Images must be PNG, JPEG, WebP or GIF.", tone: "error" });
          return true;
        }
        try {
          const bytes = await readFile(file);
          if (bytes.length > 10 * 1024 * 1024) throw new Error("Images must be under 10 MB.");
          attached.current.push({ mediaType: type, data: bytes.toString("base64"), name: path.basename(file) });
        } catch (e) {
          add({ kind: "info", text: `Couldn't attach that: ${(e as NodeJS.ErrnoException).code === "ENOENT" ? `no file at ${file}` : (e as Error).message}`, tone: "error" });
          return true;
        }
        const message = m[4]!.trim();
        if (message) {
          if (busy) {
            add({ kind: "info", text: "Attached. A turn is running, so it goes with your next message.", tone: "dim" });
            return true;
          }
          send(message);
        } else add({ kind: "info", text: `Attached ${path.basename(file)} (${attached.current.length} waiting). It goes with your next message.`, tone: "dim" });
        return true;
      }
      case "/clear": {
        const fresh = await client.openSession({ workspace: session.workspace, model: session.model, mode });
        setSession(fresh);
        await connect(fresh.id);
        add({ kind: "info", text: `New conversation ${fresh.id.slice(0, 8)}. The previous one is saved (athena -c or --resume).`, tone: "dim" });
        return true;
      }
    }
    return false;
  };

  useInput((ch, key) => {
    const ed = editor.current;
    const input = ed.value;
    const cursor = ed.cursor;
    // A waiting question takes the keyboard first.
    const question = questionRef.current;
    if (question) {
      if (question.type === "ask") {
        if (ch === "y" || ch === "Y") post({ type: "answer", id: question.id, allow: true });
        else if (ch === "n" || ch === "N" || key.escape) post({ type: "answer", id: question.id, allow: false });
        return;
      }
      // Plan: y / n, or type feedback and press Enter.
      if (!input && (ch === "y" || ch === "Y")) return post({ type: "plan_answer", id: question.id, approved: true });
      if (!input && (ch === "n" || ch === "N")) return post({ type: "plan_answer", id: question.id, approved: false });
      if (key.return && input.trim()) {
        post({ type: "plan_answer", id: question.id, approved: false, feedback: input.trim() });
        setEditor("");
        return;
      }
    }

    if (key.ctrl && ch === "c") {
      if (busy) {
        post({ type: "stop" });
        return;
      }
      if (input) {
        setEditor("");
        return;
      }
      if (ctrlC) return exit();
      setCtrlC(1);
      add({ kind: "info", text: "Press Ctrl+C again to quit.", tone: "dim" });
      setTimeout(() => setCtrlC(0), 2000);
      return;
    }
    if (key.escape && busy) return post({ type: "stop" });
    if (key.ctrl && ch === "o") {
      if (busy && thinkingRef.current) setShowThinking((s) => !s);
      else if (lastThinking.current) add({ kind: "thinking", text: lastThinking.current });
      else add({ kind: "info", text: "No thinking to show yet.", tone: "dim" });
      return;
    }
    if (key.tab && key.shift) {
      const next = PERMISSION_MODES[(PERMISSION_MODES.indexOf(mode) + 1) % PERMISSION_MODES.length]!;
      return changeMode(next);
    }
    if (key.return) {
      if (input.endsWith("\\")) {
        setEditor(input.slice(0, -1) + "\n");
        return;
      }
      const line = input.trim();
      if (!line) return;
      ed.history.push(line);
      ed.historyIdx = -1;
      setEditor("");
      if (line.startsWith("/")) {
        void runCommand(line).then((handled) => {
          if (handled) return;
          // Not built in: the server runs custom commands from .athena/commands.
          if (busy) return add({ kind: "info", text: "A turn is running. Wait for it, or press Esc to stop it.", tone: "dim" });
          send(line);
        });
        return;
      }
      if (busy) return add({ kind: "info", text: "A turn is running. Wait for it, or press Esc to stop it.", tone: "dim" });
      return send(line);
    }
    if (key.upArrow && !input.includes("\n")) {
      if (!ed.history.length) return;
      ed.historyIdx = ed.historyIdx < 0 ? ed.history.length - 1 : Math.max(0, ed.historyIdx - 1);
      setEditor(ed.history[ed.historyIdx]!);
      return;
    }
    if (key.downArrow && ed.historyIdx >= 0) {
      ed.historyIdx++;
      if (ed.historyIdx >= ed.history.length) ed.historyIdx = -1;
      setEditor(ed.historyIdx < 0 ? "" : ed.history[ed.historyIdx]!);
      return;
    }
    if (key.leftArrow) return setEditor(input, Math.max(0, cursor - 1));
    if (key.rightArrow) return setEditor(input, Math.min(input.length, cursor + 1));
    if (key.backspace || key.delete) {
      if (cursor === 0) return;
      setEditor(input.slice(0, cursor - 1) + input.slice(cursor), cursor - 1);
      return;
    }
    if (key.ctrl && ch === "u") return setEditor("");
    if (ch && !key.ctrl && !key.meta && !key.tab) setEditor(input.slice(0, cursor) + ch + input.slice(cursor), cursor + ch.length);
  });

  const elapsed = busy && startedAt ? Math.floor((Date.now() - startedAt) / 1000) : 0;
  const pct = conv.contextWindow ? Math.min(100, Math.round((contextUsed / conv.contextWindow) * 100)) : 0;

  return (
    <>
      <Static items={items}>{(item) => <ItemView key={item.id} item={item} width={width} />}</Static>

      {thinking && (
        <Box marginTop={1}>
          {showThinking ? (
            <Text color={theme.dim} italic>
              {thinking}
            </Text>
          ) : (
            <Text color={theme.dim}>✻ thinking… (ctrl+o to show)</Text>
          )}
        </Box>
      )}
      {liveText && (
        <Box marginTop={1}>
          <Text>{renderMarkdown(liveText, width)}</Text>
        </Box>
      )}
      {running.map((r) => (
        <Text key={r.id}>
          <Text color={theme.gold}>● </Text>
          <Text bold>{r.name}</Text>
          <Text color={theme.dim}>({r.preview})</Text>
        </Text>
      ))}

      {helper && (
        <Text>
          <Text color={theme.dim}>{"  ↳ "}</Text>
          <Text color={theme.tealBright}>helper</Text>
          <Text color={theme.dim}>{` ${helper.description} (${helper.kind}) · ${helper.calls} calls${helper.current ? ` · ${helper.current}` : ""}`}</Text>
        </Text>
      )}
      {question && <QuestionView q={question} />}

      <Box marginTop={1} borderStyle="round" borderColor={busy ? theme.gold : theme.teal} paddingX={1} flexDirection="column">
        <InputLine value={input} cursor={cursor} placeholder={question?.type === "plan" ? "y approves · n declines · or type what to change and press Enter" : busy ? "Working… (Esc to stop)" : "Message Athena"} />
      </Box>
      <Box paddingX={1} justifyContent="space-between">
        <Text>
          <Text color={modeColor[mode]} bold>
            {MODE_LABELS[mode]}
          </Text>
          <Text color={theme.dim}> (shift+tab)</Text>
          {busy && <Text color={theme.gold}>{`  ✻ working ${elapsed}s`}</Text>}
          {rc && <Text color={theme.teal} bold>{"  ◉ remote control"}</Text>}
        </Text>
        <Text color={theme.dim}>
          {conv.model.replace(/^[^:]+:/, "").replace(/^hf\.co\/[^/]+\//, "")} · think {conv.thinking ?? "default"} · {pct}% of {Math.round(conv.contextWindow / 1024)}k
        </Text>
      </Box>
    </>
  );
}

function ItemView({ item, width }: { item: Item; width: number }) {
  switch (item.kind) {
    case "banner":
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Text>
            <Text color={theme.gold} bold>
              ◆ Athena
            </Text>
          </Text>
          {item.lines.map((l, i) => (
            <Text key={i} color={theme.dim}>
              {l}
            </Text>
          ))}
          <Text color={theme.dim}>/help for keys and commands</Text>
        </Box>
      );
    case "user":
      return (
        <Box marginTop={1}>
          <Text color={theme.teal} bold>
            {"> "}
          </Text>
          <Text>{item.text}</Text>
        </Box>
      );
    case "assistant":
      return (
        <Box marginTop={1}>
          <Text>{renderMarkdown(item.text, width)}</Text>
        </Box>
      );
    case "thinking":
      return (
        <Box marginTop={1} borderStyle="single" borderColor={theme.dim} borderLeft borderRight={false} borderTop={false} borderBottom={false} paddingLeft={1}>
          <Text color={theme.dim} italic>
            {item.text}
          </Text>
        </Box>
      );
    case "tool":
      return (
        <Box flexDirection="column">
          <Text>
            <Text color={item.error ? theme.error : theme.teal}>● </Text>
            <Text bold>{item.name}</Text>
            <Text color={theme.dim}>({item.preview})</Text>
          </Text>
          <Text>
            <Text color={theme.dim}>{"  ⎿ "}</Text>
            <Text color={item.error ? theme.error : theme.dim}>{item.result}</Text>
            {item.more > 0 && <Text color={theme.dim}>{` (+${item.more} lines)`}</Text>}
          </Text>
        </Box>
      );
    case "plan":
      return (
        <Box flexDirection="column" marginTop={1}>
          {item.steps.map((s, i) => (
            <Text key={i}>
              <Text color={s.status === "done" ? theme.ok : s.status === "in_progress" ? theme.gold : theme.dim}>
                {s.status === "done" ? "  ✔ " : s.status === "in_progress" ? "  ▸ " : "  ○ "}
              </Text>
              <Text color={s.status === "done" ? theme.dim : undefined} strikethrough={s.status === "done"}>
                {s.text}
              </Text>
            </Text>
          ))}
        </Box>
      );
    case "info":
      return (
        <Text color={item.tone === "error" ? theme.error : item.tone === "ok" ? theme.ok : theme.dim}>{item.text}</Text>
      );
  }
}

function QuestionView({ q }: { q: PendingQuestion }) {
  if (q.type === "ask") {
    return (
      <Box marginTop={1} borderStyle="round" borderColor={theme.gold} paddingX={1} flexDirection="column">
        <Text color={theme.goldBright} bold>
          Permission needed · {q.request.tool}
        </Text>
        <Text>{q.request.summary}</Text>
        <Text color={theme.dim}>{q.request.reason}</Text>
        <Text>
          <Text color={theme.teal} bold>
            y
          </Text>
          <Text> allow · </Text>
          <Text color={theme.teal} bold>
            n
          </Text>
          <Text> decline</Text>
        </Text>
      </Box>
    );
  }
  return (
    <Box marginTop={1} borderStyle="round" borderColor={theme.teal} paddingX={1} flexDirection="column">
      <Text color={theme.tealBright} bold>
        Plan · {q.plan.summary}
      </Text>
      {q.plan.steps.map((s, i) => (
        <Text key={i}>{`  ${i + 1}. ${s}`}</Text>
      ))}
      <Text color={theme.dim}>y approve · n decline · or type what to change below and press Enter</Text>
    </Box>
  );
}

function InputLine({ value, cursor, placeholder }: { value: string; cursor: number; placeholder: string }) {
  if (!value) {
    return (
      <Text>
        <Text color={theme.teal}>{"> "}</Text>
        <Text inverse> </Text>
        <Text color={theme.dim}>{placeholder}</Text>
      </Text>
    );
  }
  const before = value.slice(0, cursor);
  const at = value[cursor] ?? " ";
  const after = value.slice(cursor + 1);
  return (
    <Text>
      <Text color={theme.teal}>{"> "}</Text>
      {before}
      <Text inverse>{at === "\n" ? " \n" : at}</Text>
      {after}
    </Text>
  );
}

function preview(args: Record<string, unknown>): string {
  const main = args.command ?? args.path ?? args.pattern ?? args.query ?? args.id ?? args.summary ?? Object.values(args)[0];
  const s = typeof main === "string" ? main : JSON.stringify(main ?? "");
  const one = s.replace(/\s+/g, " ");
  return one.length > 70 ? one.slice(0, 67) + "…" : one;
}
