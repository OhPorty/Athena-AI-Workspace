// Live sessions: the server owns every agent. Clients connect to a session,
// send prompts, and answer the questions it asks (permission, plan approval).
// A question waits until some client answers it, so closing the terminal
// mid-turn and reconnecting later (or from the web app) picks up where it was.

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import {
  createAgent,
  expandCommand,
  IMAGE_TYPES,
  type ImagePart,
  type RemoteHost,
  type RunOptions,
  type SessionControl,
  type Tool,
  openStore,
  storePath,
  type AgentEvent,
  type AgentSession,
  type AthenaConfig,
  type CreateAgentOptions,
  type PermissionMode,
  type PermissionRequest,
  type PlanDecision,
  type SessionInfo,
} from "@athena/core";
import { disconnectedHost, type ConnectorLink } from "./connect.ts";
import type { CreateSessionBody, PendingQuestion, PromptImage, RunningReply, ServerMessage, SessionDetail, SessionSummary, SettingsUpdate } from "./protocol.ts";

export type AgentFactory = (opts: CreateAgentOptions) => Promise<AgentSession>;

/** Who is asking. Local clients with the server token act as the owner. */
export interface Viewer {
  accountId?: string;
  owner: boolean;
}
export const LOCAL_OWNER: Viewer = { owner: true };

interface Waiting {
  question: PendingQuestion;
  resolve: (answer: unknown) => void;
}

export interface Listener {
  send(msg: ServerMessage): void;
}

const MAX_IMAGES = 6;

export class LiveSession {
  readonly listeners = new Set<Listener>();
  private waiting = new Map<string, Waiting>();
  private controller?: AbortController;
  private pendingSettings?: SettingsUpdate;
  busy = false;
  agent!: AgentSession;
  /** The reply in progress, so a page opened in the middle of it sees everything so far. */
  private running?: RunningReply;
  /** The athena-connect connection giving it its folder now, if any. */
  remoteLink?: { connected: boolean };

  /** Whether a computer is connected to this conversation's folder right now. */
  connectedRemotely(): boolean {
    return !!this.remoteLink?.connected;
  }

  get id(): string {
    return this.agent.session.id;
  }

  /** A scheduled run: nobody is there to answer. */
  private unattended = false;

  /** Called by the agent when it needs a yes. Waits for a client to answer (declined at once during a scheduled run). */
  ask(request: PermissionRequest): Promise<boolean> {
    if (this.unattended) {
      this.broadcast({ type: "event", event: { type: "notice", text: `Declined, since a scheduled run can't ask: ${request.summary}` } });
      return Promise.resolve(false);
    }
    return this.question({ type: "ask", id: randomUUID(), request }) as Promise<boolean>;
  }

  approvePlan(plan: { summary: string; steps: string[] }): Promise<PlanDecision> {
    if (this.unattended) return Promise.resolve({ approved: true });
    return this.question({ type: "plan", id: randomUUID(), plan }) as Promise<PlanDecision>;
  }

  private question(q: PendingQuestion): Promise<unknown> {
    return new Promise((resolve) => {
      this.waiting.set(q.id, { question: q, resolve });
      this.broadcast({ type: "question", question: q });
      // A question that may go unanswered: after its time, the answer is no.
      const expires = q.type === "ask" ? q.request.expiresInMs : undefined;
      const summary = q.type === "ask" ? q.request.summary : q.plan.summary;
      if (expires) {
        setTimeout(() => {
          if (!this.waiting.delete(q.id)) return;
          resolve(false);
          this.broadcast({ type: "question_closed", id: q.id });
          this.broadcast({ type: "event", event: { type: "notice", text: `No answer in ${Math.round(expires / 60_000) || 1} min, so that's a no: ${summary}` } });
        }, expires).unref();
      }
    });
  }

  answer(id: string, value: unknown): boolean {
    const w = this.waiting.get(id);
    if (!w) return false;
    this.waiting.delete(id);
    w.resolve(value);
    this.broadcast({ type: "question_closed", id });
    return true;
  }

  pending(): PendingQuestion[] {
    return [...this.waiting.values()].map((w) => w.question);
  }

  broadcast(msg: ServerMessage) {
    for (const l of this.listeners) l.send(msg);
  }

  summary(): SessionSummary {
    const s = this.agent.session;
    return {
      id: s.id, workspace: s.workspace, model: s.model, mode: this.agent.agent.mode, title: s.title,
      createdAt: s.createdAt, lastActive: s.lastActive, busy: this.busy, control: s.control ?? "web",
    };
  }

  // --- remote control ---------------------------------------------------
  // A terminal that runs athena rc (or /rc) makes the conversation drivable
  // from the website. Its connection holds that open: when the terminal
  // closes, remote control ends (after a short grace, in case it's only
  // reconnecting), and the website can only watch again.

  /** Where its control state is saved (set by the manager). */
  store?: { setControl(id: string, control: SessionControl): void };
  private remoteHolders = new Set<object>();
  private endTimer?: NodeJS.Timeout;
  static END_GRACE_MS = 10_000;

  get control(): SessionControl {
    return this.agent.session.control ?? "web";
  }

  setControl(control: SessionControl) {
    if (this.agent.session.control === control) return;
    this.agent.session.control = control;
    this.store?.setControl(this.id, control);
    this.broadcast({ type: "control", control });
  }

  /** A terminal connection starts (on) or stops (off) remote control. */
  remoteControl(holder: object, on: boolean) {
    if (on) {
      this.remoteHolders.add(holder);
      clearTimeout(this.endTimer);
      this.setControl("remote");
    } else {
      this.remoteHolders.delete(holder);
      if (!this.remoteHolders.size) this.setControl("terminal");
    }
  }

  /** End every connection holding remote control that can be ended (athena-connect), telling it why. */
  endRemote(message: string) {
    for (const h of this.remoteHolders) (h as { end?: (m: string) => void }).end?.(message);
  }

  /** A connection closed: if it held remote control and nothing else does, end it soon. */
  disconnected(holder: object) {
    if (!this.remoteHolders.delete(holder) || this.remoteHolders.size) return;
    clearTimeout(this.endTimer);
    this.endTimer = setTimeout(() => {
      if (!this.remoteHolders.size && this.control === "remote") this.setControl("ended");
    }, LiveSession.END_GRACE_MS);
    this.endTimer.unref();
  }

  /** Whether the website may drive it (rather than only watch). */
  get webMayDrive(): boolean {
    return this.control === "web" || this.control === "remote";
  }

  detail(): SessionDetail {
    const set = this.agent.settings();
    return {
      ...this.summary(),
      tier: set.tier,
      tierWhy: set.tierWhy,
      contextWindow: set.contextWindow,
      thinking: set.thinking,
      maxContextWindow: set.maxContextWindow,
      supportsThinking: set.supportsThinking,
      thinkingLevels: set.thinkingLevels,
      supportsVision: set.supportsVision,
      pendingSettings: this.pendingSettings,
      messages: this.agent.agent.messages,
      pending: this.pending(),
      commands: this.agent.commands.map((c) => ({ name: c.name, description: c.description })),
      mcp: this.agent.mcp,
    };
  }

  setMode(mode: PermissionMode) {
    this.agent.setMode(mode);
    this.broadcast({ type: "mode", mode });
  }

  /**
   * Change model, thinking level or context window. During a turn the change
   * waits until it ends, so a model never switches partway through a step.
   */
  async configure(update: SettingsUpdate): Promise<{ applied: boolean }> {
    if (this.busy) {
      this.pendingSettings = { ...this.pendingSettings, ...update };
      this.broadcast({ type: "settings", settings: { ...this.agent.settings(), ...stripNull(this.pendingSettings) }, pending: true });
      return { applied: false };
    }
    const settings = await this.agent.configure(update);
    this.broadcast({ type: "settings", settings });
    return { applied: true };
  }

  /** Check attached images and store them, so every client can show them by reference. */
  private keepImages(attached: PromptImage[]): ImagePart[] {
    if (attached.length > MAX_IMAGES) throw new Error(`At most ${MAX_IMAGES} images per message.`);
    if (this.agent.settings().supportsVision === false) {
      throw new Error(`${this.agent.settings().model} can't see images. Switch to a model that can, or describe the image in words.`);
    }
    return attached.map((im) => {
      if (!IMAGE_TYPES.includes(im.mediaType)) throw new Error("Images must be PNG, JPEG, WebP or GIF.");
      if (typeof im.data !== "string" || !im.data) throw new Error("An attached image was empty.");
      const ref = this.agent.blobs.put(Buffer.from(im.data, "base64"), im.mediaType);
      return { mediaType: im.mediaType, ref, data: im.data, ...(im.name ? { name: String(im.name).slice(0, 120) } : {}) };
    });
  }

  /** Run one turn. Resolves when it ends; events go to every connected client. */
  async prompt(text: string, attached: PromptImage[] = [], opts: { unattended?: boolean; run?: RunOptions } = {}): Promise<void> {
    if (this.busy) throw new Error("A turn is already running in this session.");
    // A folder on another computer that isn't connected: say so, rather than start a reply that can't reach it.
    const workspace = this.agent.session.workspace;
    if (workspace.startsWith("remote:") && !this.connectedRemotely()) {
      const machine = workspace.split(":")[1] || "That computer";
      throw new Error(`${machine} isn't connected right now, so Athena can't reach that folder. Run athena-connect in the folder to continue this conversation (it picks up where you left off).`);
    }
    let images: ImagePart[] | undefined;
    if (attached.length) {
      try {
        images = this.keepImages(attached);
      } catch (err) {
        this.broadcast({ type: "error", message: (err as Error).message });
        return;
      }
    }
    // Custom slash commands expand into their prompt; unknown ones are an error, not a message to the model.
    const slash = text.match(/^\/([\w.-]+)(?:\s+([\s\S]*))?$/);
    if (slash) {
      const cmd = this.agent.commands.find((c) => c.name === slash[1]);
      if (!cmd) {
        const names = this.agent.commands.map((c) => `/${c.name}`).join(", ");
        this.broadcast({ type: "error", message: `Unknown command /${slash[1]}.${names ? ` Custom commands: ${names}.` : ""}` });
        return;
      }
      text = expandCommand(cmd, slash[2] ?? "");
    }
    this.busy = true;
    this.unattended = !!opts.unattended;
    this.controller = new AbortController();
    this.running = { fromMessage: this.agent.agent.messages.length, startedAt: Date.now(), text, events: [] };
    // Mirror what the store records, so summaries are current without re-reading it.
    this.agent.session.title ??= text.slice(0, 80);
    this.agent.session.lastActive = Date.now();
    this.broadcast({ type: "turn_start", text, ...(images ? { images: images.map(({ data: _d, ...ref }) => ref) } : {}) });
    if (this.running && images) this.running.images = images.map(({ data: _d, ...ref }) => ref);
    try {
      for await (const event of this.agent.agent.run(text, this.controller.signal, images, opts.run)) {
        this.broadcast({ type: "event", event });
        this.remember(event);
        if (event.type === "plan") this.broadcast({ type: "plan", steps: event.steps });
        // An approved plan takes the conversation out of plan mode (saved, and shown everywhere), like Claude Code.
        if (event.type === "mode" && event.reason === "plan approved") this.setMode(event.mode);
      }
    } catch (err) {
      this.broadcast({ type: "error", message: (err as Error).message });
    } finally {
      this.running = undefined;
      this.busy = false;
      this.unattended = false;
      this.controller = undefined;
      // A model the turn loaded may now say which thinking levels it takes: clients get them to offer.
      if (await this.agent.refreshModel().catch(() => false)) this.broadcast({ type: "settings", settings: this.agent.settings() });
      const pending = this.pendingSettings;
      this.pendingSettings = undefined;
      if (pending) {
        await this.configure(pending).catch((err: Error) => this.broadcast({ type: "error", message: `Couldn't change the settings: ${err.message}` }));
      }
    }
  }

  /** What a viewer gets first: the conversation's state, its open questions, and the reply in progress. */
  hello(): ServerMessage {
    return { type: "hello", session: this.summary(), pending: this.pending(), ...(this.running ? { running: { ...this.running, events: [...this.running.events] } } : {}) };
  }

  /** Keep a reply's events as it goes, merging streamed text and thinking into whole pieces. */
  private remember(event: AgentEvent) {
    const r = this.running;
    // What the engine says as it goes is for the moment only: a viewer who comes later gets the next.
    if (!r || event.type === "engine") return;
    const last = r.events.at(-1);
    if ((event.type === "text" || event.type === "thinking") && last?.type === event.type) {
      r.events[r.events.length - 1] = { ...last, text: last.text + event.text };
    } else r.events.push(event);
  }

  stop() {
    this.controller?.abort();
    // Questions can't be answered once the turn is stopped: decline them so the turn can end.
    for (const [id, w] of this.waiting) {
      this.waiting.delete(id);
      w.resolve(w.question.type === "ask" ? false : { approved: false, feedback: "The person stopped the turn." });
      this.broadcast({ type: "question_closed", id });
    }
  }
}

export interface SessionManagerOptions {
  config: AthenaConfig;
  factory?: AgentFactory;
  /** Tools the server adds to each conversation (e.g. schedule), given who it belongs to. */
  extraTools?: (who: { viewer: Viewer; cwd: string; model: () => string | undefined }) => Tool[];
  /** Override the database path (tests). */
  dbPath?: string;
  /** Start research in the background for a conversation (research.inBackground); calls back when it's done. */
  startResearch?: (input: { question: string; depth: string; workspace: string; sessionId: string; owner?: string; model?: string }, done: (summary: { content: string; page?: { path: string; title: string } }) => void) => string;
  /** Each person's own settings (default model and mode, memory, pages, research in background). */
  personal?: (accountId: string | undefined) => { defaultModel?: string; defaultMode?: PermissionMode; longTermMemory?: boolean; autoPages?: boolean; researchInBackground?: boolean; codeMode?: boolean };
  /** The owner's account, if there is one: conversations started on this computer share its memory. */
  ownerAccountId?: () => string | undefined;
}

export class SessionManager {
  private live = new Map<string, LiveSession>();
  private factory: AgentFactory;

  constructor(private opts: SessionManagerOptions) {
    this.factory = opts.factory ?? createAgent;
  }

  private get store() {
    return openStore(storePath(this.opts.config, this.opts.dbPath));
  }

  /** Stop every session's running turn and background commands (server shutdown). */
  shutdown() {
    for (const l of this.live.values()) {
      l.stop();
      l.agent.agent.close();
    }
  }

  list(workspace?: string, viewer: Viewer = LOCAL_OWNER): SessionSummary[] {
    const scope = viewer.accountId ? { id: viewer.accountId, includeUnowned: viewer.owner } : undefined;
    return this.store.listSessions(workspace, 100, scope).map((s) => this.live.get(s.id)?.summary() ?? summaryOf(s));
  }

  /**
   * Local clients (the server token, i.e. someone on this computer) see everything.
   * A logged-in account sees its own sessions; the owner also sees sessions from before accounts existed.
   */
  private canSee(info: { accountId?: string }, viewer: Viewer): boolean {
    if (!viewer.accountId) return viewer.owner;
    if (!info.accountId) return viewer.owner;
    return info.accountId === viewer.accountId;
  }

  /** Start a new session, or continue one ("latest" or an id). */
  async open(body: CreateSessionBody, viewer: Viewer = LOCAL_OWNER): Promise<LiveSession> {
    const workspace = path.resolve(body.workspace);
    const st = await fs.stat(workspace).catch(() => undefined);
    if (!st?.isDirectory()) throw new HttpError(400, `Workspace ${workspace} is not a folder.`);
    let resume = body.resume;
    if (resume === "latest") {
      const latest = this.list(workspace, viewer)[0];
      if (!latest) throw new HttpError(404, "No earlier conversation in this workspace.");
      resume = latest.id;
    }
    if (resume) {
      const info = this.store.getSession(resume);
      if (!info || !this.canSee(info, viewer)) throw new HttpError(404, `No session ${resume}.`);
    }
    if (resume && this.live.has(resume)) {
      const l = this.live.get(resume)!;
      if (body.mode) l.setMode(body.mode);
      this.claim(l, body, viewer);
      return l;
    }
    const mine = this.opts.personal?.(viewer.accountId) ?? {};
    let model = body.model ?? mine.defaultModel ?? this.opts.config.defaultModel;
    if (resume) model = body.model ?? this.store.getSession(resume)?.model ?? model;
    if (!model) throw new HttpError(400, 'No model given and no "defaultModel" in ~/.athena/config.json.');
    const live = await this.start({ model, cwd: workspace, resume, mode: body.mode ?? (resume ? undefined : mine.defaultMode), accountId: viewer.accountId });
    if (!resume) live.setControl(body.control && !viewer.accountId ? "terminal" : "web");
    this.claim(live, body, viewer);
    return live;
  }

  /** A terminal picking a conversation back up after its remote control ended takes it over again. */
  private claim(live: LiveSession, body: CreateSessionBody, viewer: Viewer) {
    if (body.control && !viewer.accountId && live.control === "ended") live.setControl("terminal");
  }

  setTitle(id: string, title: string) {
    this.store.setTitle(id, title);
  }

  /**
   * A connector gave Athena access to a folder on its computer: a new conversation there, under remote
   * control while it stays connected. The connector's terminal sees the conversation and can type in it.
   */
  async openRemote(link: ConnectorLink, account: { id: string; owner: boolean }, fresh = false): Promise<{ live: LiveSession; resumed: boolean }> {
    const mine = this.opts.personal?.(account.id) ?? {};
    const workspace = `remote:${link.info.machine}:${link.info.folder}`;
    const viewer: Viewer = { accountId: account.id, owner: account.owner };
    // The latest conversation in this folder on this computer, unless asked for a new one, or another terminal has it now.
    const latest = fresh ? undefined : this.list(workspace, viewer).find((s) => s.workspace === workspace);
    const running = latest && this.live.get(latest.id);
    let live: LiveSession;
    let resumed = false;
    if (latest && !(running && (running.busy || running.connectedRemotely()))) {
      if (running) {
        // Open somewhere (e.g. the website) since its terminal closed: rebuild its tools around this connection in place,
        // so whoever is watching stays with it.
        running.agent.agent.close();
        running.agent = await this.build(running, { model: running.agent.settings().model, cwd: workspace, resume: latest.id, accountId: account.id, remote: link });
        live = running;
      } else {
        live = await this.start({ model: latest.model, cwd: workspace, resume: latest.id, accountId: account.id, remote: link });
      }
      resumed = true;
    } else {
      const model = mine.defaultModel ?? this.opts.config.defaultModel;
      if (!model) throw new HttpError(400, 'No model set on the Athena server ("defaultModel").');
      live = await this.start({ model, cwd: workspace, accountId: account.id, remote: link, mode: mine.defaultMode });
    }
    live.remoteLink = link;
    live.setControl("remote");
    live.remoteControl(link, true);
    live.listeners.add(link.listener);
    link.onClose(() => {
      live.listeners.delete(link.listener);
      if (live.remoteLink === link) live.remoteLink = undefined;
      live.stop();
      live.disconnected(link);
    });
    if (resumed) live.broadcast(live.hello());
    return { live, resumed };
  }

  /**
   * Delete a conversation for good. A running one is stopped first; whoever is watching is told,
   * and a computer connected with athena-connect for it is disconnected.
   */
  async delete(id: string, viewer: Viewer = LOCAL_OWNER, blobs?: { remove(ref: string): void }): Promise<boolean> {
    const info = this.store.getSession(id);
    if (!info || !this.canSee(info, viewer)) throw new HttpError(404, `No session ${id}.`);
    const l = this.live.get(id);
    if (l) {
      l.stop();
      l.agent.agent.close();
      // Let a stopped turn finish writing before its conversation goes.
      for (let i = 0; i < 200 && l.busy; i++) await new Promise((r) => setTimeout(r, 50));
      if (l.busy) throw new HttpError(409, "The running turn didn't stop; try again in a moment.");
      l.endRemote("This conversation was deleted, so Athena no longer has access to this folder.");
      l.broadcast({ type: "deleted" });
      l.listeners.clear();
      this.live.delete(id);
    }
    const r = this.store.deleteSession(id);
    for (const ref of r.unusedImages) blobs?.remove(ref);
    return r.deleted;
  }

  /** A session by id, loading it from the database if it isn't running. */
  async get(id: string, viewer: Viewer = LOCAL_OWNER): Promise<LiveSession> {
    const info = this.store.getSession(id);
    if (!info || !this.canSee(info, viewer)) throw new HttpError(404, `No session ${id}.`);
    const l = this.live.get(id);
    if (l) return l;
    return this.start({ model: info.model, cwd: info.workspace, resume: id, accountId: info.accountId });
  }

  private async start(o: StartOptions): Promise<LiveSession> {
    const live = new LiveSession();
    live.agent = await this.build(live, o);
    live.store = this.store;
    this.live.set(live.id, live);
    return live;
  }

  /** The conversation's agent: its model, tools and memory (rebuilt in place when its computer reconnects). */
  private async build(live: LiveSession, o: StartOptions): Promise<AgentSession> {
    // A folder on another computer: reopened without its connector, every request says it isn't connected.
    const remote = o.remote ?? (o.cwd.startsWith("remote:") ? disconnectedHost(o.cwd) : undefined);
    try {
      return await this.factory({
        model: o.model, cwd: o.cwd, resume: o.resume, mode: o.mode, config: this.opts.config, dbPath: this.opts.dbPath, accountId: o.accountId, remote,
        memoryAccountId: o.accountId ? undefined : this.opts.ownerAccountId?.(),
        ...(() => {
          const p = this.opts.personal?.(o.accountId) ?? {};
          return { longTermMemory: p.longTermMemory, autoPages: p.autoPages, researchInBackground: p.researchInBackground, codeMode: p.codeMode };
        })(),
        onToolProgress: (call, text) => live.broadcast({ type: "tool_progress", id: call.id, text }),
        startResearch: this.opts.startResearch
          ? async (question, depth) =>
              this.opts.startResearch!(
                { question, depth, workspace: o.cwd, sessionId: live.id, owner: o.accountId ?? this.opts.ownerAccountId?.(), model: live.agent?.settings().model },
                (summary) => {
                  // The conversation hears back: shown now, and told to the model with the next message.
                  live.broadcast({ type: "event", event: { type: "notice", text: `Research finished: ${summary.content.split("\n")[0]}` } });
                  if (summary.page) live.broadcast({ type: "event", event: { type: "page", ...summary.page } });
                  live.agent.agent.addNote(`Research you started in the background has finished.\n${summary.content}`);
                },
              )
          : undefined,
        extraTools: this.opts.extraTools?.({ viewer: { accountId: o.accountId, owner: !o.accountId }, cwd: o.cwd, model: () => live.agent?.settings().model }),
        ask: (req) => live.ask(req),
        approvePlan: (plan) => live.approvePlan(plan),
        onSubagentEvent: (run, event) => {
          // Text and thinking stream in tiny pieces; the UI only needs the helper's tool activity.
          if (event.type === "tool_start" || event.type === "tool_end" || event.type === "turn_end") {
            live.broadcast({ type: "subagent", description: run.description, kind: run.kind, event });
          }
        },
      });
    } catch (err) {
      throw new HttpError(400, (err as Error).message);
    }
  }
}

interface StartOptions {
  model: string;
  cwd: string;
  resume?: string;
  mode?: PermissionMode;
  accountId?: string;
  remote?: RemoteHost;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function stripNull(u: SettingsUpdate): Partial<{ model: string; thinking: SettingsUpdate["thinking"] & string; contextWindow: number }> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(u)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

function summaryOf(s: SessionInfo): SessionSummary {
  return {
    id: s.id, workspace: s.workspace, model: s.model, mode: (s.mode as PermissionMode) ?? "ask", title: s.title,
    createdAt: s.createdAt, lastActive: s.lastActive, busy: false, control: s.control ?? "web",
  };
}
