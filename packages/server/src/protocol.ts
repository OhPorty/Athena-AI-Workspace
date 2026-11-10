// What travels between the Athena server and its clients (terminal app, web
// app). HTTP for sessions and history; one WebSocket per session for the live
// stream, since permission and plan questions go both ways mid-turn.

import type { AgentEvent, ConversationSettings, ImagePart, Message, PermissionMode, PermissionRequest, PlanStep, ThinkingLevel } from "@athena/core";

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

export interface CreateSessionBody {
  workspace: string;
  /** "<provider>:<model>"; defaults to the server's configured model. */
  model?: string;
  mode?: PermissionMode;
  /** Continue a session: its id, or "latest" for the workspace's most recent one. */
  resume?: string;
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
  | { type: "answer"; id: string; allow: boolean }
  | { type: "plan_answer"; id: string; approved: boolean; feedback?: string }
  | { type: "stop" }
  | { type: "mode"; mode: PermissionMode };

/** Server -> client over the session's WebSocket. */
export type ServerMessage =
  | { type: "hello"; session: SessionSummary; pending: PendingQuestion[] }
  | { type: "turn_start"; text: string; images?: ImagePart[] }
  | { type: "event"; event: AgentEvent }
  | { type: "question"; question: PendingQuestion }
  | { type: "question_closed"; id: string }
  | { type: "mode"; mode: PermissionMode }
  /** The conversation's model, thinking level or context window changed (pending: applies after the running turn). */
  | { type: "settings"; settings: ConversationSettings; pending?: boolean }
  /** Progress of a long-running tool (research) while it runs. */
  | { type: "tool_progress"; id: string; text: string }
  | { type: "plan"; steps: PlanStep[] }
  /** Progress from inside a subagent (the task tool). */
  | { type: "subagent"; description: string; kind: string; event: AgentEvent }
  | { type: "error"; message: string };
