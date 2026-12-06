import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelOverride } from "./adapt/profile.ts";
import type { PermissionMode } from "./permissions/modes.ts";
import type { HooksConfig } from "./extensions/hooks.ts";
import type { McpServerConfig } from "./extensions/mcp.ts";
import { type ProviderConfig } from "./providers/index.ts";

export interface AthenaConfig {
  /** "<provider>:<model>", e.g. "anthropic:claude-opus-5-5" */
  defaultModel?: string;
  providers: Record<string, ProviderConfig>;
  /** Context window to request from engines that need one set (Ollama, Apollo). */
  contextWindow?: number;
  /** Running pages to see whether they work: switch it off, or name the Chromium to use. */
  browser?: { enabled?: boolean; path?: string };
  /** Checks made from what the person asks for (on unless switched off). */
  /** Turn what the person asked for into test programs and run them (off unless enabled). */
  checks?: { enabled?: boolean };
  /** Per-model overrides keyed by "<provider>:<model>": tier, text tool calls, context window, temperature. */
  models?: Record<string, ModelOverride>;
  /** Model that runs subagents (the task tool), "<provider>:<model>". Default: the main model. */
  subagentModel?: string;
  /** Model that writes conversation summaries, "<provider>:<model>". Default: the model in use. */
  summarizer?: string;
  /** Permission mode new sessions start in: ask, auto-edit, full-auto or plan. Default: ask. */
  defaultMode?: PermissionMode;
  /** Your own scripts run at points in a turn (before_tool, after_tool, prompt, turn_end). */
  hooks?: HooksConfig;
  /** MCP servers: { name: { command, args, env } } or { name: { url, headers } }. */
  mcpServers?: Record<string, McpServerConfig>;
  /** Web search: a SearXNG-compatible engine (SearXNG, degoog), e.g. { "url": "http://192.168.1.125:4444/api" }. */
  search?: { url: string };
  /** Server settings for the web app. */
  server?: {
    /** Address to listen on. Default 127.0.0.1 (this computer only); "0.0.0.0" opens it to your network. */
    host?: string;
    /** Port. Default 9500 (the old Athena's). */
    port?: number;
    /** Set when a reverse proxy sits in front, so the real client address and https are used. */
    trustProxy?: boolean;
    /** The address people open, e.g. https://athena.example.com (checked on live connections). */
    publicOrigin?: string;
    /** `athena serve` sets up a login service (systemd) so Athena starts at boot. Default true. */
    startAtLogin?: boolean;
  };
  /** Research: embedding and decision models, and whether conversations run it in the background. */
  research?: { embedModel?: string; system1Model?: string; inBackground?: boolean };
  /** Server-wide defaults (each person can change their own in settings). */
  longTermMemory?: boolean;
  autoPages?: boolean;
  /** Code mode: the model calls tools from JavaScript it writes (a repl tool) instead of one call at a time. Default off. */
  codeMode?: boolean;
  /** Language servers: on unless enabled is false; servers adds or replaces them by name. */
  lsp?: { enabled?: boolean; servers?: Record<string, { command: string[]; extensions: string[]; rootMarkers?: string[]; languageId?: string; initializationOptions?: unknown; disabled?: boolean }> };
  /** Skills and custom commands (by name) switched off. */
  disabledSkills?: string[];
  disabledCommands?: string[];
  /** Conversation database. Default: ~/.athena/athena.db */
  dbPath?: string;
}

export const CONFIG_DIR = path.join(os.homedir(), ".athena");
export const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

export async function loadConfig(file = CONFIG_PATH): Promise<AthenaConfig> {
  let user: Partial<AthenaConfig> = {};
  try {
    user = JSON.parse(await fs.readFile(file, "utf8")) as Partial<AthenaConfig>;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`Could not read ${file}: ${(err as Error).message}`);
  }
  return {
    ...user,
    ...(process.env.ATHENA_DB ? { dbPath: process.env.ATHENA_DB } : {}),
    // No engine is built in: Athena uses the ones the person adds.
    providers: { ...(user.providers ?? {}) },
  };
}
