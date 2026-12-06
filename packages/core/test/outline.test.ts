import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { THRESHOLDS } from "../src/adapt/profile.ts";
import { Agent } from "../src/loop/agent.ts";
import { ConversationMemory, POLICIES } from "../src/memory/memory.ts";
import type { ChatRequest, Message, Provider, StreamEvent } from "../src/providers/types.ts";
import { syntaxNote } from "../src/tools/checks.ts";
import { parseModule, scriptOutline, usesModules } from "../src/tools/js.ts";
import { outlineFiles, outlineOf } from "../src/tools/outline.ts";
import { coreTools } from "../src/tools/index.ts";
import type { PermissionRequest } from "../src/tools/types.ts";

const tmp = (n: string) => fs.mkdtemp(path.join(os.tmpdir(), `athena-${n}-`));

describe("syntax check of modules", () => {
  it("reads a module as one, without a package.json that says so", async () => {
    const dir = await tmp("syn");
    const check = async (name: string, text: string) => {
      await fs.writeFile(path.join(dir, name), text);
      return syntaxNote(path.join(dir, name), dir);
    };
    expect(await check("a.js", 'import { b } from "./b.js";\nif (!b) { return; }\n')).toBe("\nSyntax check FAILED: line 2: 'return' outside of function — if (!b) { return; }");
    expect(await check("b.js", "export const x = (1;\n")).toContain("FAILED: line 1");
    expect(await check("c.mjs", "const x = ;\n")).toContain("FAILED");
    expect(await check("d.js", 'import { b } from "./b.js";\nexport default b;\nawait b;\n')).toBe(" Syntax check passed.");
    expect(await check("e.js", "const fs = require('fs');\nmodule.exports = fs;\n")).toBe(" Syntax check passed.");
    expect(await check("f.js", "const x = (1;\n")).toContain("FAILED");
    expect(await check("g.js", 'import React from "react";\nexport const G = () => <p>hi</p>;\n')).toBe(""); // JSX: not ours to judge
  });

  it("knows a module by what it uses", () => {
    for (const s of ['import a from "a"', 'import "./a.js"', 'import{a}from"a"', "export default 1", "export { a }", "  export async function f() {}"]) expect(usesModules(s), s).toBe(true);
    for (const s of ["const a = require('a')", 'import("./a.js").then(f)', "// export const a", "exports.a = 1", 'const s = "import a from b"']) expect(usesModules(s), s).toBe(false);
    expect(parseModule("export const a = 1").program).toBeTruthy();
  });
});

describe("outlines", () => {
  it("say what a script offers: parameters, members, what comes back", () => {
    expect(
      scriptOutline(`
const V = Object.freeze({ add(a, b) {}, zero: 0 });
export { V as Vec };
export function createInput(canvas, { lock = true } = {}) { const keys = {}; return { get key() { return keys; }, rightDown: false, reset(all) {} }; }
export const step = (state, dt) => { state.t += dt; };
export const MAX = 8;
export class Enemy { constructor(x) {} hit(n) {} }
export default { start() {} };
function hidden() {}
`),
    ).toEqual([
      "Vec { add(a, b), zero }",
      "createInput(canvas, { lock = true } = {}) returns { key, rightDown, reset(all) }",
      "step(state, dt)",
      "MAX = 8",
      "class Enemy { constructor(x), hit(n) }",
      "default { start() }",
    ]);
    // Every return counts, its own only.
    expect(scriptOutline("export function g(a) { if (a) return { ok: true, wood: 1 }; const f = () => { return { inner: 1 }; }; return { ok: false }; }")).toEqual(["g(a) returns some of { ok, wood }"]);
    expect(scriptOutline("export function h(a) { if (a) return null; return { x: 1 }; }")).toEqual(["h(a) returns some of { x }, or something else"]);
    expect(scriptOutline("export const k = (a) => ({ y: 1, z() {} });")).toEqual(["k(a) returns { y, z() }"]);
    expect(scriptOutline("function start(p) {}\nmodule.exports = { start };")).toEqual(["start(p)"]);
    expect(scriptOutline("export const = ;")).toEqual([]);
  });

  it("cover other languages, and pages", () => {
    expect(outlineOf("a.py", "import os\nLIMIT = 3\nclass A(B):\n    def go(self, x: int) -> int:\n        y = 1\n\nasync def main():\n    pass\n")).toEqual(["LIMIT = 3", "class A(B):", "    def go(self, x: int) -> int:", "async def main():"]);
    expect(outlineOf("a.rs", "use x;\npub struct P { a: u8 }\nimpl P {\n    pub fn new(a: u8) -> Self {\n        let b = 1;\n")).toEqual(["pub struct P { a: u8 }", "impl P", "    pub fn new(a: u8) -> Self"]);
    expect(outlineOf("a.ts", "const a = 1;\nexport interface X {\n  y: 1;\n}\nexport function f(a: number): void {\n")).toEqual(["export interface X", "export function f(a: number): void"]);
    expect(outlineOf("a.html", '<div id="hud"></div><script type="module" src="app.js"></script><script>1</script>')).toEqual(["ids: hud", "scripts: app.js (module), inline"]);
    expect(outlineOf("a.txt", "hello")).toEqual([]);
  });

  it("keep to their size, newest work first, and skip what isn't there", async () => {
    const dir = await tmp("out");
    for (let i = 0; i < 8; i++) await fs.writeFile(path.join(dir, `f${i}.js`), Array.from({ length: 120 }, (_, k) => `export function f${i}_${k}(a, b) {}`).join("\n"));
    const text = outlineFiles(dir, ["f7.js", "gone.js", "f6.js", "f5.js", "f4.js", dir], 2000);
    expect(text.length).toBeLessThan(2600);
    expect(text).toMatch(/^f7\.js \(120 lines\)\n {2}f7_0\(a, b\)/);
    expect(text).toContain("  …");
    expect(text).toMatch(/Also: .*f4\.js \(120 lines\)/);
    expect(text).not.toContain("gone.js");
  });
});

describe("clearing within a turn", () => {
  const policy = POLICIES.standard;
  const round = (mem: ConversationMemory, i: number, p: string, name = "write", size = 3000) => {
    mem.add({ role: "assistant", content: `Step ${i}.`, toolCalls: [{ id: `c${i}`, name, args: name === "write" ? { path: p, content: "x".repeat(size) } : { path: p } }] });
    mem.add({ role: "tool", toolCallId: `c${i}`, toolName: name, content: name === "write" ? `done ${i}` : `${i}:${"r".repeat(size - String(i).length - 1)}` });
  };

  it("leaves what the files offer, as they are on disk, and keeps the prompt the same until more is cleared", async () => {
    const dir = await tmp("clear");
    await fs.writeFile(path.join(dir, "input.js"), "export function createInput(c) { return { key: 1 }; }\n");
    await fs.writeFile(path.join(dir, "math.js"), "export const V3 = { add(a, b) {} };\n");
    const mem = new ConversationMemory({ systemPrompt: "s", policy, contextWindow: 6144 });
    mem.setOutliner((paths, max) => outlineFiles(dir, paths, max));
    mem.beginTurn("make a game");
    round(mem, 1, "input.js");
    round(mem, 2, path.join(dir, "math.js"));
    expect(JSON.stringify(mem.context())).not.toContain("on disk now");
    round(mem, 3, "math.js", "read");
    round(mem, 4, "math.js", "read");
    round(mem, 5, "math.js", "read");
    const first = mem.context();
    const tools = (msgs: Message[]) => msgs.filter((m) => m.role === "tool").map((m) => m.content);
    const at = tools(first).findIndex((c) => c.includes("on disk now"));
    expect(tools(first).slice(0, at).every((c) => !c.includes("on disk now") && c.includes("cleared"))).toBe(true);
    expect(tools(first)[at]).toContain(
      "\nThe files of this turn as they are on disk now (read one to see all of it):\n" +
        "math.js (2 lines)\n  V3 { add(a, b) }\ninput.js (2 lines)\n  createInput(c) returns { key }",
    );
    expect(tools(first)[0]).toContain("recall id m3 shows it, m2 the whole call, or run the call again.]");
    // What the model said along the way stays; the long arguments are gone, with nothing in their place.
    expect(first.filter((m) => m.role === "assistant").slice(0, 2).map((m) => [m.content, Object.keys((m as { toolCalls: { args: object }[] }).toolCalls[0]!.args)])).toEqual([["Step 1.", ["path"]], ["Step 2.", ["path"]]]);
    // A file changes; the prompt so far doesn't.
    await fs.writeFile(path.join(dir, "input.js"), "export function other() {}\n");
    round(mem, 6, "a.js", "read", 200);
    expect(mem.context().slice(0, first.length)).toEqual(first);
    // The next clearing writes a new one, and only that one is there.
    for (let i = 7; i <= 12; i++) round(mem, i, "a.js", "read");
    const later = JSON.stringify(mem.context());
    expect(later.match(/on disk now/g)).toHaveLength(1);
    expect(later).toContain("other()");
    expect(later).not.toContain("createInput");
  });

  it("works in an agent's turn, and never for a folder on another computer", async () => {
    for (const local of [true, false]) {
      const cwd = await tmp("agent");
      const requests: ChatRequest[] = [];
      let n = 0;
      const provider: Provider = {
        id: "s",
        async *chat(req): AsyncIterable<StreamEvent> {
          requests.push(structuredClone({ ...req, signal: undefined }));
          if (n++ < 20) yield { type: "tool_call", call: { id: `c${n}`, name: "write", args: { path: `f${n}.js`, content: `export function made${n}(a) {}\n${"// filler\n".repeat(700)}` } } };
          else yield { type: "text", text: "Done." };
          yield { type: "done", stopReason: n <= 20 ? "tool_calls" : "end" };
        },
        listModels: async () => [],
      };
      const agent = new Agent({ provider, model: "m", tools: coreTools, cwd, systemPrompt: "s", ask: async () => true, mode: "full-auto", contextWindow: 16384, showWrittenPages: local, profile: { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "" } });
      for await (const _ of agent.run("go"));
      const seen = JSON.stringify(requests[19]!.messages);
      expect(seen.includes("on disk now")).toBe(local);
      expect(seen).toContain("cleared to save space");
    }
  });
});

describe("permission", () => {
  async function asked(command: string, mode: "auto-edit" | "full-auto", answer = true) {
    const cwd = await tmp("ask");
    const reqs: PermissionRequest[] = [];
    let n = 0;
    const provider: Provider = {
      id: "s",
      async *chat(): AsyncIterable<StreamEvent> {
        if (n++ === 0) yield { type: "tool_call", call: { id: "c", name: "bash", args: { command } } };
        else yield { type: "text", text: "ok" };
        yield { type: "done", stopReason: n === 1 ? "tool_calls" : "end" };
      },
      listModels: async () => [],
    };
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd, systemPrompt: "s", mode, ask: async (r) => (reqs.push(r), answer) });
    for await (const _ of agent.run("go"));
    return { reqs, ran: await fs.stat(path.join(cwd, "ran")).then(() => true, () => false) };
  }

  it("is asked for once per command, with every reason", async () => {
    const both = await asked("touch ran && kill -0 $$", "auto-edit");
    expect(both.reqs).toHaveLength(1);
    expect(both.reqs[0]!.reason).toMatch(/^This session asks before running commands that change things\. This command .*stops running processes/);
    expect(both.ran).toBe(true);
    const no = await asked("touch ran && kill -0 $$", "auto-edit", false);
    expect([no.reqs.length, no.ran]).toEqual([1, false]);
  });

  it("is still asked for on its own by what always asks, and by the mode", async () => {
    const always = await asked("touch ran && kill -0 $$", "full-auto");
    expect(always.reqs.map((r) => r.reason)).toEqual([expect.stringMatching(/^This command .*stops running processes/)]);
    expect((await asked("rm -rf x; touch ran", "full-auto", false)).ran).toBe(false);
    expect((await asked("touch ran", "auto-edit")).reqs.map((r) => r.reason)).toEqual(["This session asks before running commands that change things."]);
  });
});
