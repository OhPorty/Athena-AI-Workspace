// Editing ~/.athena/config.json from the settings page and /config. The file
// stays the source of truth: changes go to the raw file (so built-in defaults
// aren't written into it), saved atomically and readable only by its owner.
// Secrets (API keys, MCP env and header values) never leave the server: they
// are shown as "set, ending 1234" and can only be replaced or removed.

import { promises as fs } from "node:fs";
import path from "node:path";
import { CONFIG_PATH } from "./config.ts";
import { PERMISSION_MODES } from "./permissions/modes.ts";
import { DEFAULT_PROVIDERS } from "./providers/index.ts";

export type RawConfig = Record<string, any>;

export interface Secret {
  set: boolean;
  last4?: string;
  /** From an environment variable rather than the file. */
  env?: string;
}

export async function readRawConfig(file = CONFIG_PATH): Promise<RawConfig> {
  try {
    return JSON.parse(await fs.readFile(file, "utf8")) as RawConfig;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Could not read ${file}: ${(e as Error).message}`);
  }
}

export async function writeRawConfig(raw: RawConfig, file = CONFIG_PATH): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  await fs.rename(tmp, file);
  await fs.chmod(file, 0o600);
}

const MASK = "••••";
const secret = (value: unknown, env?: string): Secret =>
  typeof value === "string" && value ? { set: true, last4: value.slice(-4) } : env && process.env[env] ? { set: true, env } : { set: false, ...(env ? { env } : {}) };
const maskMap = (m: Record<string, string> | undefined) => (m ? Object.fromEntries(Object.keys(m).map((k) => [k, MASK])) : undefined);

/**
 * The config as the settings page sees it: secrets replaced by what's set.
 * Built-in providers the file doesn't mention are listed too (marked builtin),
 * so their keys can be entered.
 */
export function redactConfig(raw: RawConfig): RawConfig {
  const out: RawConfig = structuredClone(raw);
  const own = (out.providers ?? {}) as Record<string, any>;
  const builtins = Object.entries(DEFAULT_PROVIDERS).filter(([name]) => !(name in own));
  if (builtins.length) out.providers = { ...own, ...Object.fromEntries(builtins.map(([name, p]) => [name, { ...p, builtin: true }])) };
  for (const p of Object.values((out.providers ?? {}) as Record<string, any>)) {
    p.apiKey = secret(p.apiKey, p.apiKeyEnv);
  }
  for (const s of Object.values((out.mcpServers ?? {}) as Record<string, any>)) {
    if (s.env) s.env = maskMap(s.env);
    if (s.headers) s.headers = maskMap(s.headers);
  }
  return out;
}

/** Whether a change sets or replaces a secret (those need a secure connection). */
export function touchesSecrets(patch: RawConfig): boolean {
  const keys = Object.values((patch.providers ?? {}) as Record<string, any>).some((p) => p && typeof p.apiKey === "string" && p.apiKey !== "");
  const mcp = Object.values((patch.mcpServers ?? {}) as Record<string, any>).some(
    (s) => s && [s.env, s.headers].some((m: Record<string, string> | undefined) => m && Object.values(m).some((v) => v !== MASK)),
  );
  return keys || mcp;
}

const isObj = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Apply a change from the settings page. Objects merge; null removes a key.
 * apiKey: a string sets it, "" or null removes it, missing keeps it.
 * MCP env/header values shown masked keep their stored value.
 */
export function applyPatch(raw: RawConfig, patch: RawConfig): RawConfig {
  const next: RawConfig = structuredClone(raw);
  const merge = (target: Record<string, any>, change: Record<string, any>, at: string[]) => {
    for (const [k, v] of Object.entries(change)) {
      const here = [...at, k];
      // The first change to a built-in provider starts from its built-in settings.
      if (at.length === 1 && at[0] === "providers" && isObj(v) && !isObj(target[k]) && k in DEFAULT_PROVIDERS) target[k] = structuredClone(DEFAULT_PROVIDERS[k]);
      if (v === null) delete target[k];
      else if (at[0] === "providers" && at.length === 2 && k === "apiKey") {
        if (v === "" || isObj(v)) {
          if (v === "") delete target[k];
        } else target[k] = String(v);
      } else if (at[0] === "mcpServers" && at.length === 2 && (k === "env" || k === "headers") && isObj(v)) {
        const old = (target[k] ?? {}) as Record<string, string>;
        target[k] = Object.fromEntries(Object.entries(v).map(([name, val]) => [name, val === MASK ? old[name] : String(val)]).filter(([, val]) => val !== undefined));
      } else if (isObj(v) && !(at.length === 0 && k === "hooks")) {
        target[k] = isObj(target[k]) ? target[k] : {};
        merge(target[k], v, here);
      } else target[k] = v;
    }
  };
  merge(next, patch, []);
  validate(next);
  return next;
}

const MODEL = /^[\w.-]+:.+$|^[^\s:]+(:[^\s]+)?$/;
function validate(c: RawConfig) {
  const model = (v: unknown, name: string) => {
    if (v !== undefined && (typeof v !== "string" || !MODEL.test(v))) throw new Error(`${name} should be a model name like ollama:qwen3.5:4b.`);
  };
  model(c.defaultModel, "defaultModel");
  model(c.subagentModel, "subagentModel");
  model(c.summarizer, "summarizer");
  if (c.defaultMode !== undefined && !PERMISSION_MODES.includes(c.defaultMode)) throw new Error(`defaultMode must be one of ${PERMISSION_MODES.join(", ")}.`);
  if (c.contextWindow !== undefined && !(Number.isInteger(c.contextWindow) && c.contextWindow >= 2048)) throw new Error("contextWindow must be a whole number, at least 2048.");
  if (c.search !== undefined && !(isObj(c.search) && /^https?:\/\//.test(String(c.search.url ?? "")))) throw new Error("search.url must start with http:// or https://.");
  for (const [name, p] of Object.entries((c.providers ?? {}) as Record<string, any>)) {
    if (!isObj(p) || !["ollama", "openai-compat", "anthropic", "gemini"].includes(p.type)) throw new Error(`Provider ${name} needs a type: ollama, openai-compat, anthropic or gemini.`);
    if (p.baseUrl !== undefined && !/^https?:\/\//.test(String(p.baseUrl))) throw new Error(`Provider ${name}: the address must start with http:// or https://.`);
    if (p.type === "openai-compat" && !p.baseUrl) throw new Error(`Provider ${name} needs its address (baseUrl).`);
  }
  for (const [name, s] of Object.entries((c.mcpServers ?? {}) as Record<string, any>)) {
    if (!isObj(s) || !(typeof s.command === "string" || typeof s.url === "string")) throw new Error(`MCP server ${name} needs a command or a url.`);
  }
  if (c.hooks !== undefined) {
    if (!isObj(c.hooks)) throw new Error("hooks must be an object of events.");
    for (const [ev, list] of Object.entries(c.hooks)) {
      if (!["before_tool", "after_tool", "prompt", "turn_end"].includes(ev)) throw new Error(`Unknown hook event ${ev} (before_tool, after_tool, prompt, turn_end).`);
      if (!Array.isArray(list) || !list.every((h) => isObj(h) && typeof h.command === "string" && h.command.trim())) throw new Error(`Each ${ev} hook needs a command.`);
    }
  }
  if (c.server?.port !== undefined && !(Number.isInteger(c.server.port) && c.server.port > 0 && c.server.port < 65536)) throw new Error("server.port must be a port number.");
}

/** Settings each person chooses for themselves. Unset ones follow the server's. */
export interface PersonalSettings {
  defaultModel?: string;
  defaultMode?: (typeof PERMISSION_MODES)[number];
  longTermMemory?: boolean;
  autoPages?: boolean;
  researchInBackground?: boolean;
}

export const PERSONAL_KEYS = ["defaultModel", "defaultMode", "longTermMemory", "autoPages", "researchInBackground"] as const;

export function checkPersonal(p: Record<string, unknown>): PersonalSettings {
  const out: PersonalSettings = {};
  for (const [k, v] of Object.entries(p)) {
    if (!(PERSONAL_KEYS as readonly string[]).includes(k)) throw new Error(`Unknown personal setting ${k}.`);
    if (v === null || v === undefined) continue;
    if (k === "defaultModel") {
      if (typeof v !== "string" || !MODEL.test(v)) throw new Error("defaultModel should be a model name.");
      out.defaultModel = v;
    } else if (k === "defaultMode") {
      if (!PERMISSION_MODES.includes(v as never)) throw new Error(`defaultMode must be one of ${PERMISSION_MODES.join(", ")}.`);
      out.defaultMode = v as PersonalSettings["defaultMode"];
    } else {
      if (typeof v !== "boolean") throw new Error(`${k} should be on or off.`);
      (out as Record<string, boolean>)[k] = v;
    }
  }
  return out;
}
