// MCP servers: external tool providers (a GitHub server, a database, ...)
// listed in the person's own config. Their tools appear to the model as
// mcp__<server>__<tool>. Tools the server marks read-only run freely; others
// follow the session's permission mode. Servers come only from the person's
// config: a project folder must not be able to launch programs.
//
// One connection per server is shared by every session in the process, and a
// server that fails to start is reported and skipped, never fatal.

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { JSONSchema } from "../providers/types.ts";
import { resolveSchema } from "../tools/schema.ts";
import { fail, ok, type Tool } from "../tools/types.ts";

export type McpServerConfig = (
  | { command: string; args?: string[]; env?: Record<string, string>; cwd?: string }
  | { url: string; headers?: Record<string, string> }
) & { /** Switched off in settings: not started. */ disabled?: boolean };

export interface McpStatus {
  name: string;
  ok: boolean;
  tools: number;
  error?: string;
}

interface Connection {
  client: Client;
  tools: Tool[];
}

const MAX_RESULT = 30_000;

function safeName(s: string): string {
  return s.replace(/[^A-Za-z0-9_-]/g, "_");
}

async function connect(name: string, cfg: McpServerConfig): Promise<Connection> {
  const client = new Client({ name: "athena", version: "0.1.0" });
  const transport =
    "url" in cfg
      ? new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers ?? {} } })
      : new StdioClientTransport({
          command: cfg.command,
          args: cfg.args ?? [],
          env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) },
          cwd: cfg.cwd,
          stderr: "ignore",
        });
  await withTimeout(client.connect(transport), 30_000, `${name} didn't start within 30s`);
  const listed = await withTimeout(client.listTools(), 15_000, `${name} didn't list its tools`);
  const tools: Tool[] = listed.tools.map((t) => ({
    name: `mcp__${safeName(name)}__${safeName(t.name)}`,
    description: `[${name} MCP server] ${t.description ?? t.name}`.slice(0, 1200),
    readOnly: t.annotations?.readOnlyHint === true,
    parameters: t.inputSchema ? resolveSchema(t.inputSchema as JSONSchema) : { type: "object" },
    async run(args) {
      try {
        const res = await client.callTool({ name: t.name, arguments: args });
        const parts = (res.content as { type: string; text?: string; mimeType?: string }[] | undefined) ?? [];
        let text = parts.map((p) => (p.type === "text" ? (p.text ?? "") : `[${p.type}${p.mimeType ? ` ${p.mimeType}` : ""} content]`)).join("\n");
        if (!text && res.structuredContent) text = JSON.stringify(res.structuredContent, null, 2);
        if (text.length > MAX_RESULT) text = `${text.slice(0, MAX_RESULT)}\n[... ${text.length - MAX_RESULT} more characters cut]`;
        return res.isError ? fail(text || "The tool reported an error.") : ok(text || "(no output)");
      } catch (err) {
        return fail(`${name} MCP server: ${(err as Error).message}`);
      }
    },
  }));
  return { client, tools };
}

function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

const connections = new Map<string, Promise<Connection>>();

/** Tools from every configured server, connecting on first use. Failures are reported in status. */
export async function mcpTools(servers: Record<string, McpServerConfig> | undefined): Promise<{ tools: Tool[]; status: McpStatus[] }> {
  const tools: Tool[] = [];
  const status: McpStatus[] = [];
  for (const [name, cfg] of Object.entries(servers ?? {})) {
    if (cfg.disabled) continue;
    const key = `${name}:${JSON.stringify(cfg)}`;
    let conn = connections.get(key);
    if (!conn) {
      conn = connect(name, cfg);
      connections.set(key, conn);
    }
    try {
      const c = await conn;
      tools.push(...c.tools);
      status.push({ name, ok: true, tools: c.tools.length });
    } catch (err) {
      connections.delete(key); // try again next session
      status.push({ name, ok: false, tools: 0, error: (err as Error).message });
    }
  }
  return { tools, status };
}

export async function closeMcp() {
  const all = [...connections.values()];
  connections.clear();
  for (const c of all) await c.then((x) => x.client.close()).catch(() => undefined);
}
