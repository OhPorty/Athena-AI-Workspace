import { mkdtempSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { applyPatch, readRawConfig, redactConfig, touchesSecrets, writeRawConfig, checkPersonal } from "../src/settings.ts";

describe("editing the config file", () => {
  const raw = {
    defaultModel: "ollama:qwen3.5:4b",
    providers: { anthropic: { type: "anthropic", apiKey: "sk-ant-secret-9876" }, local: { type: "openai-compat", baseUrl: "http://x/v1" } },
    mcpServers: { gh: { command: "gh-mcp", env: { TOKEN: "ghp_secret" } } },
    custom: { keep: true },
  };

  it("never shows secrets, only that they're set", () => {
    const r = redactConfig(raw);
    expect(r.providers.anthropic.apiKey).toEqual({ set: true, last4: "9876" });
    expect(r.providers.local.apiKey).toEqual({ set: false });
    expect(r.mcpServers.gh.env).toEqual({ TOKEN: "••••" });
    expect(JSON.stringify(r)).not.toContain("secret");
    expect(raw.providers.anthropic.apiKey).toBe("sk-ant-secret-9876");
  });

  it("merges changes, keeps secrets unless replaced, and removes with null", () => {
    const shown = redactConfig(raw);
    // Saving what the page showed changes nothing secret.
    const same = applyPatch(raw, { providers: { anthropic: shown.providers.anthropic }, mcpServers: { gh: { env: shown.mcpServers.gh.env } } });
    expect(same.providers.anthropic.apiKey).toBe("sk-ant-secret-9876");
    expect(same.mcpServers.gh.env.TOKEN).toBe("ghp_secret");
    expect(touchesSecrets({ providers: { anthropic: shown.providers.anthropic } })).toBe(false);
    expect(touchesSecrets({ providers: { anthropic: { apiKey: "new" } } })).toBe(true);
    const next = applyPatch(raw, { providers: { anthropic: { apiKey: "" } }, defaultModel: "ollama:qwen3.6:35b-a3b", custom: null, research: { inBackground: true } });
    expect(next.providers.anthropic.apiKey).toBeUndefined();
    expect(next.custom).toBeUndefined();
    expect(next.research).toEqual({ inBackground: true });
    expect(() => applyPatch(raw, { defaultMode: "yolo" })).toThrow("defaultMode");
    expect(() => applyPatch(raw, { hooks: { before_tool: [{ match: "bash" }] } })).toThrow("needs a command");
    expect(() => applyPatch(raw, { providers: { x: { type: "openai-compat" } } })).toThrow("baseUrl");
    expect(applyPatch(raw, { hooks: { turn_end: [{ command: "notify" }] } }).hooks).toEqual({ turn_end: [{ command: "notify" }] });
  });

  it("lists the built-in providers so their keys can be entered, and saves a key for one", () => {
    const shown = redactConfig({});
    expect(shown.providers.gemini).toMatchObject({ type: "gemini", builtin: true });
    expect(shown.providers.anthropic.builtin).toBe(true);
    expect(redactConfig(raw).providers.anthropic.builtin).toBeUndefined(); // in the file, so not just built in
    const next = applyPatch({}, { providers: { gemini: { apiKey: "AIza-key-1234" } } });
    expect(next.providers.gemini).toEqual({ type: "gemini", apiKeyEnv: "GEMINI_API_KEY", apiKey: "AIza-key-1234" });
  });

  it("writes the file readable only by its owner", async () => {
    const file = path.join(mkdtempSync(path.join(os.tmpdir(), "athena-cfg-")), "config.json");
    await writeRawConfig(raw, file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(await readRawConfig(file)).toEqual(raw);
  });

  it("checks personal settings", () => {
    expect(checkPersonal({ defaultMode: "plan", autoPages: false, researchInBackground: null })).toEqual({ defaultMode: "plan", autoPages: false });
    expect(() => checkPersonal({ theme: "dark" })).toThrow("Unknown");
    expect(() => checkPersonal({ longTermMemory: "yes" })).toThrow("on or off");
  });
});
