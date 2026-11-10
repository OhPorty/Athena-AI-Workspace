// What travels between the Athena server and its clients (terminal app, web
// app). HTTP for sessions and history; one WebSocket per session for the live
// stream, since permission and plan questions go both ways mid-turn.

import type { AgentEvent, Message, PermissionMode, PermissionRequest, PlanStep } from "@athena/core";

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

export interface SessionDetail extends SessionSummary {
  tier: string;
  tierWhy: string;
  contextWindow: number;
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

export type PendingQuestion =
  | { type: "ask"; id: string; request: PermissionRequest }
  | { type: "plan"; id: string; plan: { summary: string; steps: string[] } };

/** Client -> server over the session's WebSocket. */
export type ClientMessage =
  | { type: "prompt"; text: string }
  | { type: "answer"; id: string; allow: boolean }
  | { type: "plan_answer"; id: string; approved: boolean; feedback?: string }
  | { type: "stop" }
  | { type: "mode"; mode: PermissionMode };

/** Server -> client over the session's WebSocket. */
export type ServerMessage =
  | { type: "hello"; session: SessionSummary; pending: PendingQuestion[] }
  | { type: "turn_start"; text: string }
  | { type: "event"; event: AgentEvent }
  | { type: "question"; question: PendingQuestion }
  | { type: "question_closed"; id: string }
  | { type: "mode"; mode: PermissionMode }
  | { type: "plan"; steps: PlanStep[] }
  /** Progress from inside a subagent (the task tool). */
  | { type: "subagent"; description: string; kind: string; event: AgentEvent }
  | { type: "error"; message: string };
