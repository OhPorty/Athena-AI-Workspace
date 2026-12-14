// What travels between the Athena server and its clients (terminal app, web
// app). HTTP for sessions and history; one WebSocket per session for the live
// stream, since permission and plan questions go both ways mid-turn.

import type { HardwareReading } from "./hardware.ts";
import type { AgentEvent, RoundStats, ConversationSettings, ImagePart, Message, SessionControl, PermissionMode, PermissionRequest, PlanStep, ThinkingLevel } from "@athena/core";

export interface SessionSummary {
  id: string;
  workspace: string;
  model: string;
  mode: PermissionMode;
  title?: string;
  createdAt: number;
  lastActive: number;
  /** True while a turn is running. */
  busy: boolean;
  /** Who can drive it (see SessionControl). */
  control: SessionControl;
}

/** An image sent with a prompt: base64 bytes. */
export interface PromptImage {
  mediaType: string;
  data: string;
  name?: string;
}

export interface SessionDetail extends SessionSummary {
  tier: string;
  tierWhy: string;
  contextWindow: number;
  thinking?: ThinkingLevel;
  /** The most the model can take, when known. */
  maxContextWindow?: number;
  /** False when the model doesn't think. */
  supportsThinking?: boolean;
  /** The thinking levels the model's engine reported for it, lowest first; undefined until it has. */
  thinkingLevels?: string[];
  /** False when the model can't see images. */
  supportsVision?: boolean;
  /** A settings change waiting for the running turn to end. */
  pendingSettings?: SettingsUpdate;
  /** The full conversation, nothing shortened. */
  messages: Message[];
  /** Questions waiting for an answer (e.g. asked while no client was connected). */
  pending: PendingQuestion[];
  /** Custom slash commands this session offers. */
  commands: { name: string; description: string }[];
  /** Configured MCP servers and whether they connected. */
  mcp: { name: string; ok: boolean; tools: number; error?: string }[];
}

/** GET /api/sessions/:id/monitor: what the conversation's model steps took, and what the server's computer is doing. */
export interface SessionMonitor {
  rounds: RoundStats;
  hardware: HardwareReading;
}

export interface CreateSessionBody {
  workspace: string;
  /** "<provider>:<model>"; defaults to the server's configured model. */
  model?: string;
  mode?: PermissionMode;
  /** Continue a session: its id, or "latest" for the workspace's most recent one. */
  resume?: string;
  /** Terminals say how they're driving it: "terminal", or "remote" for athena rc. */
  control?: "terminal" | "remote";
}

/** What a conversation can change on the fly. */
export interface SettingsUpdate {
  model?: string;
  thinking?: ThinkingLevel | null;
  contextWindow?: number;
}

export type PendingQuestion =
  | { type: "ask"; id: string; request: PermissionRequest }
  | { type: "plan"; id: string; plan: { summary: string; steps: string[] } };

/** Client -> server over the session's WebSocket. */
export type ClientMessage =
  | { type: "prompt"; text: string; images?: PromptImage[] }
  /** From a terminal: this connection turns remote control on (athena rc, /rc) or off. Closing it ends remote control. */
  | { type: "remote_control"; on: boolean }
  | { type: "answer"; id: string; allow: boolean }
  | { type: "plan_answer"; id: string; approved: boolean; feedback?: string }
  | { type: "stop" }
  | { type: "mode"; mode: PermissionMode };

/** Server -> client over the session's WebSocket. */
export type ServerMessage =
  /** The first message to each viewer. `running`: the reply in progress, for a page opened in the middle of it. */
  | { type: "hello"; session: SessionSummary; pending: PendingQuestion[]; running?: RunningReply }
  | { type: "turn_start"; text: string; images?: ImagePart[] }
  | { type: "event"; event: AgentEvent }
  | { type: "question"; question: PendingQuestion }
  | { type: "question_closed"; id: string }
  | { type: "mode"; mode: PermissionMode }
  /** The conversation's model, thinking level or context window changed (pending: applies after the running turn). */
  | { type: "settings"; settings: ConversationSettings; pending?: boolean }
  /** Who can drive the conversation changed (remote control started or ended). */
  | { type: "control"; control: SessionControl }
  /** Progress of a long-running tool (research) while it runs. */
  | { type: "tool_progress"; id: string; text: string }
  | { type: "plan"; steps: PlanStep[] }
  /** Progress from inside a subagent (the task tool). */
  | { type: "subagent"; description: string; kind: string; event: AgentEvent }
  /** The conversation was deleted: nothing more will come. */
  | { type: "deleted" }
  | { type: "error"; message: string };

/**
 * A reply in progress: the conversation's history up to `fromMessage` plus these events is what's been
 * shown so far. Streamed text and thinking are merged into whole pieces.
 */
export interface RunningReply {
  fromMessage: number;
  startedAt: number;
  text: string;
  images?: ImagePart[];
  events: AgentEvent[];
}
