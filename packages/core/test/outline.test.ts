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
import { outlineFiles, shellPaths, outlineOf } from "../src/tools/outline.ts";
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

  it("leaves what the files offer with the last cleared result, and the prompt only grows at its end until the next clearing", async () => {
    const dir = await tmp("clear");
    await fs.writeFile(path.join(dir, "input.js"), "export function createInput(c) { return { key: 1 }; }\n");
    await fs.writeFile(path.join(dir, "math.js"), "export const V3 = { add(a, b) {} };\n");
    const mem = new ConversationMemory({ systemPrompt: "s", policy, contextWindow: 6144 });
    mem.setOutliner((paths, max) => outlineFiles(dir, paths, max));
    mem.beginTurn("make a game");
    round(mem, 1, "input.js");
    round(mem, 2, path.join(dir, "math.js"));
    expect(JSON.stringify(mem.context())).not.toContain("working state");
    round(mem, 3, "math.js", "read");
    round(mem, 4, "math.js", "read");
    round(mem, 5, "math.js", "read");
    const first = mem.context();
    const tools = (msgs: Message[]) => msgs.filter((m) => m.role === "tool").map((m) => m.content);
    const at = tools(first).findIndex((c) => c.includes("working state"));
    expect(tools(first).slice(0, at).every((c) => c.includes("cleared to save space") && !c.includes("working state"))).toBe(true);
    expect(tools(first)[at]).toContain("cleared to save space");
    expect(tools(first)[at]).toContain("[Athena's working state at this point, when older output was cleared. Athena keeps this for you; it is not from the person.");
    expect(tools(first)[at]).toContain(
      "The files of this turn as they were on disk at this point (outlines; read a file to see all of it):\n" +
        "math.js (2 lines)\n  V3 { add(a, b) }\ninput.js (2 lines)\n  createInput(c) returns { key }]",
    );
    expect(tools(first)[0]).toMatch(/recall id m3 shows it, m2 the whole call\.\]$/);
    expect(JSON.stringify(first)).not.toContain("run the call again");
    // What the model said along the way stays; the long arguments are gone, with nothing in their place.
    expect(first.filter((m) => m.role === "assistant").slice(0, 2).map((m) => [m.content, Object.keys((m as { toolCalls: { args: object }[] }).toolCalls[0]!.args)])).toEqual([["Step 1.", ["path"]], ["Step 2.", ["path"]]]);
    // A file changes and the model goes on: the prompt so far stays exactly as it was (only its end grows).
    await fs.writeFile(path.join(dir, "input.js"), "export function other() {}\n");
    round(mem, 6, "a.js", "read", 200);
    expect(mem.context().slice(0, first.length)).toEqual(first);
    // The next clearing writes the state again, as things are then, and only that one is there.
    for (let i = 7; i <= 12; i++) round(mem, i, "a.js", "read");
    const later = JSON.stringify(mem.context());
    expect(later.match(/working state/g)).toHaveLength(1);
    expect(later).toContain("other()");
    expect(later).not.toContain("createInput");
  });

  it("counts files a shell command read, and keeps the plan with them", async () => {
    const dir = await tmp("shell");
    await fs.mkdir(path.join(dir, "src"));
    await fs.writeFile(path.join(dir, "src", "xp.ts"), "export function xpForLevel(level: number): number {\n  return level;\n}\n");
    await fs.writeFile(path.join(dir, "plan.html"), "<p id=\"phase5\">x</p>\n");
    const mem = new ConversationMemory({ systemPrompt: "s", policy, contextWindow: 6144 });
    mem.setOutliner((paths, max) => outlineFiles(dir, paths, max), (command) => shellPaths(dir, command));
    mem.setPlanView(() => "1. [>] Build the XP curve");
    mem.beginTurn("phase 5");
    const bash = (i: number, command: string) => {
      mem.add({ role: "assistant", content: "", toolCalls: [{ id: `b${i}`, name: "bash", args: { command } }] });
      mem.add({ role: "tool", toolCallId: `b${i}`, toolName: "bash", content: Array.from({ length: 40 }, (_, n) => `output ${i}.${n} ${"x".repeat(70)}`).join("\n") });
    };
    bash(1, `cd ${dir} && for f in src/xp.ts README.md; do cat "$f"; done`);
    bash(2, `python3 -c "print(open('plan.html').read())"`);
    for (let i = 3; i <= 6; i++) bash(i, "ls");
    const kept = mem.context().filter((m) => m.role === "tool").map((m) => m.content).find((c) => c.includes("working state"))!;
    expect(kept).toContain("src/xp.ts (4 lines)\n  export function xpForLevel(level: number): number");
    expect(kept).toContain("plan.html (2 lines)\n  ids: phase5");
    expect(kept).toContain("The plan:\n1. [>] Build the XP curve");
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
      expect(seen.includes("on disk at this point")).toBe(local);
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

describe("a step for notes before clearing", () => {
  it("comes before output is cleared, runs every call made in it, and the turn goes on after it", async () => {
    const cwd = await tmp("noting");
    for (let i = 1; i <= 14; i++) await fs.writeFile(path.join(cwd, `f${i}.js`), `export function made${i}(a) {}\n${`// line of file ${i}\n`.repeat(400)}`);
    const requests: ChatRequest[] = [];
    let reads = 0;
    let notings = 0;
    const provider: Provider = {
      id: "s",
      async *chat(req): AsyncIterable<StreamEvent> {
        requests.push(structuredClone({ ...req, signal: undefined }));
        if (JSON.stringify(req.messages.at(-1)).includes("To make room, the output of these calls")) {
          // The first time a note, and a call it isn't offered; then nothing at all (not an answer: the task goes on).
          if (++notings === 1) {
            yield { type: "tool_call", call: { id: `n${notings}`, name: "working_notes", args: { add: ["f1.js exports made1(a)"] } } };
            yield { type: "tool_call", call: { id: "sneak", name: "bash", args: { command: "touch ran" } } };
          }
          yield { type: "done", stopReason: notings === 1 ? "tool_calls" : "end" };
          return;
        }
        if (reads < 14) {
          reads++;
          yield { type: "tool_call", call: { id: `r${reads}`, name: "read", args: { path: `f${reads}.js` } } };
          yield { type: "done", stopReason: "tool_calls" };
        } else {
          yield { type: "text", text: "Done." };
          yield { type: "done", stopReason: "end" };
        }
      },
      listModels: async () => [],
    };
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd, systemPrompt: "s", ask: async () => true, mode: "full-auto", contextWindow: 16384, profile: { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "" } });
    let end = "";
    for await (const ev of agent.run("read them all")) if (ev.type === "turn_end") end = ev.reason;
    expect(end).toBe("done");
    expect(reads).toBe(14);
    expect(notings).toBeGreaterThanOrEqual(2);
    const stubs = (r: ChatRequest) => JSON.stringify(r.messages).match(/cleared to save space/g)?.length ?? 0;
    const noting = requests.flatMap((r, i) => (JSON.stringify(r.messages.at(-1)).includes("To make room, the output of these calls") ? [i] : []));
    expect(noting.length).toBeGreaterThanOrEqual(2);
    for (const i of noting) {
      // The same tools are offered (another list would change the start of the prompt).
      expect(requests[i]!.tools).toEqual(requests[0]!.tools);
      // Told what is about to go; nothing more cleared yet; the step after clears it.
      expect(JSON.stringify(requests[i]!.messages)).toContain("To make room, the output of these calls is cleared from view after this step (recall can still open it), and the thinking that led to them goes with it");
      expect(stubs(requests[i]!)).toBe(stubs(requests[i - 1]!));
      expect(stubs(requests[i + 1]!)).toBeGreaterThan(stubs(requests[i]!));
    }
    // The other call ran too (a step spent on a refused call costs a whole thought); the note stayed in view.
    expect(await fs.stat(path.join(cwd, "ran")).then(() => true, () => false)).toBe(true);
    expect(JSON.stringify(requests.at(-1)!.messages)).toContain("n1. f1.js exports made1(a)");
  });
});

describe("an answer given in the step for notes", () => {
  it("ends the turn like any answer", async () => {
    const cwd = await tmp("noting-answer");
    for (let i = 1; i <= 14; i++) await fs.writeFile(path.join(cwd, `f${i}.js`), `export function made${i}(a) {}\n${`// line of file ${i}\n`.repeat(400)}`);
    let reads = 0;
    let rounds = 0;
    const provider: Provider = {
      id: "s",
      async *chat(req): AsyncIterable<StreamEvent> {
        rounds++;
        if (JSON.stringify(req.messages.at(-1)).includes("To make room, the output of these calls")) {
          yield { type: "text", text: "Here is what main.ts needs: everything." };
          yield { type: "done", stopReason: "end" };
          return;
        }
        reads++;
        yield { type: "tool_call", call: { id: `r${reads}`, name: "read", args: { path: `f${reads}.js` } } };
        yield { type: "done", stopReason: "tool_calls" };
      },
      listModels: async () => [],
    };
    const agent = new Agent({ provider, model: "m", tools: coreTools, cwd, systemPrompt: "s", ask: async () => true, mode: "full-auto", contextWindow: 16384, profile: { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "" } });
    const ends: string[] = [];
    let said = "";
    for await (const ev of agent.run("read them")) {
      if (ev.type === "turn_end") ends.push(ev.reason);
      if (ev.type === "text") said += ev.text;
    }
    expect(ends).toEqual(["done"]);
    expect(said).toBe("Here is what main.ts needs: everything.");
    expect(reads).toBeLessThan(14);
    expect(rounds).toBe(reads + 1);
  });
});
