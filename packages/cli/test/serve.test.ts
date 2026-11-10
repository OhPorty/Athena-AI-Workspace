import { describe, expect, it } from "vitest";
import { nest, parseValue } from "../src/config-command.ts";
import { unitText } from "../src/service.ts";

describe("athena serve as a service", () => {
  it("runs the server in the foreground under systemd, restarting on failure, with its log and optional env file", () => {
    const u = unitText("/opt/athena/bin/athena.js", "/home/me/.athena/server.log");
    expect(u).toContain(`ExecStart=${process.execPath} /opt/athena/bin/athena.js serve --foreground`);
    expect(u).toContain("Restart=on-failure");
    expect(u).toContain("WantedBy=default.target");
    expect(u).toContain("StandardOutput=append:/home/me/.athena/server.log");
    expect(u).toMatch(/EnvironmentFile=-.*\.athena\/env/);
  });
});

describe("/config", () => {
  it("reads values the way people type them", () => {
    expect(parseValue("on")).toBe(true);
    expect(parseValue("off")).toBe(false);
    expect(parseValue("default")).toBeNull();
    expect(parseValue("64k")).toBe(65536);
    expect(parseValue("9500")).toBe(9500);
    expect(parseValue("ollama:qwen3.5:4b")).toBe("ollama:qwen3.5:4b");
    expect(parseValue('["a"]')).toEqual(["a"]);
    expect(nest("research.inBackground", true)).toEqual({ research: { inBackground: true } });
  });
});
