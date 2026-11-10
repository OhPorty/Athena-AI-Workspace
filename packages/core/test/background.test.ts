import os from "node:os";
import { describe, expect, it } from "vitest";
import { bashOutputTool, BackgroundJobs, killShellTool } from "../src/tools/background.ts";
import { bashTool } from "../src/tools/shell.ts";
import type { ToolContext } from "../src/tools/types.ts";

const ctx = (): ToolContext => ({ cwd: os.tmpdir(), readFiles: new Map(), allowedRoots: [], ask: async () => false, background: new BackgroundJobs() });
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("background commands", () => {
  it("start, report only new output, finish and list", async () => {
    const c = ctx();
    const started = await bashTool.run({ command: "echo first; sleep 0.5; echo second", background: true }, c);
    expect(started.content).toContain("Started in the background as bg1");
    expect(started.content).toContain("first");
    await wait(800);
    const later = await bashOutputTool.run({ id: "bg1" }, c);
    expect(later.content).toContain("finished with exit code 0");
    expect(later.content).toContain("second");
    expect(later.content).not.toContain("first");
    expect((await bashOutputTool.run({}, c)).content).toContain("bg1: exited 0");
  });

  it("stops a running command", async () => {
    const c = ctx();
    await bashTool.run({ command: "sleep 30", background: true }, c);
    expect((await killShellTool.run({ id: "bg1" }, c)).content).toBe("Stopped bg1.");
    await wait(200);
    expect((await bashOutputTool.run({ id: "bg1" }, c)).content).toMatch(/finished with exit code (SIGTERM|143)/);
    expect((await bashOutputTool.run({ id: "bg9" }, c)).isError).toBe(true);
  });

  it("still asks before risky commands", async () => {
    const c = ctx();
    const res = await bashTool.run({ command: "rm -rf build", background: true }, c);
    expect(res.content).toContain("declined");
  });
});
