import type { PageCheck } from "../browser/check.ts";
import type { ImagePart } from "../providers/types.ts";
import type { RecallSource } from "../memory/memory.ts";
import type { PermissionMode } from "../permissions/modes.ts";
import type { BackgroundJobs } from "./background.ts";
import type { PlanDecision, PlanState } from "./plan.ts";
import type { JSONSchema } from "../providers/types.ts";

export interface PermissionRequest {
  tool: string;
  /** One plain-language line describing what will happen. */
  summary: string;
  /** Why this needs a yes from the person. */
  reason: string;
  /** If nobody answers within this long, the answer is no (and the question closes everywhere). */
  expiresInMs?: number;
}

export interface ToolContext {
  /** Workspace root; relative paths resolve against it. */
  cwd: string;
  /** Files read this session (absolute path -> mtime when read). Edits require an entry. */
  readFiles: Map<string, number>;
  /** Folders outside the workspace the person has allowed reading this session. */
  allowedRoots: string[];
  /** Per-session folder for throwaway scripts and experiments; writable without asking. */
  scratchDir?: string;
  /** Optional wrapper for shell commands, e.g. a sandbox for eval runs. Gets and returns argv. */
  wrapShell?: (argv: string[]) => string[];
  /** The turn's plan and todo list. */
  plan?: PlanState;
  /** Ask the person to approve a plan. Without it, plans are approved automatically. */
  approvePlan?: (plan: { summary: string; steps: string[] }) => Promise<PlanDecision>;
  /** The permission mode in force for this round (plan until a plan is approved, for small models). */
  mode?: PermissionMode;
  /** Background commands for this session. */
  background?: BackgroundJobs;
  /** This conversation's memory, for the recall tool. */
  memory?: RecallSource;
  /** This workspace's language servers (code navigation, errors after edits). */
  lsp?: import("../lsp/manager.ts").LanguageServers;
  /** Report progress of a long-running tool (shown under the running tool). */
  progress?: (text: string) => void;
  /** Ask the person. Resolves true when they allow it. */
  ask(req: PermissionRequest): Promise<boolean>;
  signal?: AbortSignal;
  /** Code mode: run a script whose tool calls go through the agent's checks (set by the agent). */
  runScript?: (code: string) => Promise<ToolResult>;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  /** A page the tool made (an .html file in the workspace) for clients to show in a panel. */
  page?: { path: string; title: string };
  /** Documents or images to offer the person to open or download (paths relative to the workspace). */
  files?: { path: string; bytes: number }[];
  /** For a model that sees: shown with the result. */
  images?: ImagePart[];
  /** What a run of the page showed. */
  pageCheck?: PageCheck;
}

export interface Tool {
  name: string;
  description: string;
  parameters: JSONSchema;
  /** Read-only tools never change anything (used by plan mode later). */
  readOnly: boolean;
  /** Why a call asks the person whatever the mode, if it does (the tool itself does the asking). */
  alwaysAsks?(args: Record<string, unknown>, ctx: ToolContext): string | undefined;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult>;
}

export const ok = (content: string): ToolResult => ({ content });
export const fail = (content: string): ToolResult => ({ content, isError: true });
