import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgent, type AthenaConfig, type Provider } from "@athena/core";
import { describe, expect, it } from "vitest";
import { evalConfig } from "../src/config.ts";

const echo = path.resolve(import.meta.dirname, "../../core/test/fixtures/mcp-echo.mjs");

describe("evals", () => {
  it("run without the person's MCP servers and hooks, with everything else as configured", async () => {
    const config = {
      providers: { ollama: { type: "ollama" } },
      defaultModel: "ollama:x",
      mcpServers: { real: { command: process.execPath, args: [echo] } },
      hooks: { before_tool: [{ command: "touch /tmp/should-not-run" }] },
    } as unknown as AthenaConfig;
    expect(evalConfig(config)).toEqual({ providers: config.providers, defaultModel: "ollama:x", mcpServers: {}, hooks: undefined });

    const offered: string[][] = [];
    const provider: Provider = {
      id: "fake",
      async *chat(req) {
        offered.push((req.tools ?? []).map((t) => t.name));
        yield { type: "text", text: "ok" };
        yield { type: "done", stopReason: "end" };
      },
      listModels: async () => [],
    };
    const toolsWith = async (c: AthenaConfig) => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-evalcfg-"));
      const { agent } = await createAgent({ config: c, model: "ollama:big-30b", provider, cwd: dir, dbPath: path.join(dir, "a.db"), snapshots: false, lsp: false, longTermMemory: false, ask: async () => false });
      for await (const _ of agent.run("hi"));
      return offered.at(-1)!;
    };
    expect((await toolsWith({ ...config, hooks: undefined })).some((n) => n.startsWith("mcp__"))).toBe(true); // what it keeps out
    const tools = await toolsWith(evalConfig(config));
    expect(tools).toContain("bash");
    expect(tools.some((n) => n.startsWith("mcp__"))).toBe(false);
  });
});
