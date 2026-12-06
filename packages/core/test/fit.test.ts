import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import { THRESHOLDS, type Tier } from "../src/adapt/profile.ts";
import { ConversationMemory, POLICIES } from "../src/memory/memory.ts";
import type { ChatRequest, Provider, StreamEvent } from "../src/providers/types.ts";
import { coreTools } from "../src/tools/index.ts";
import { fitNote, misfits } from "../src/tools/fit.ts";

async function project(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-fit-"));
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await fs.writeFile(path.join(dir, f), text);
  }
  return dir;
}
const INPUT = "export function createInput(c) {\n  const keys = {};\n  return { get key() { return keys; }, rightDown: false, reset() {} };\n}\n";

describe("files that don't fit together", () => {
  it("finds what broke a real game: a missing export, method, entry point and page element", async () => {
    const dir = await project({
      "index.html": '<canvas id="gl"></canvas>\n<script type="module">import { initGame } from "./js/main.js"; initGame();</script>',
      "js/input.js": INPUT,
      "js/main.js": 'import { createInput, KEYS } from "./input.js";\nconst canvas = document.getElementById("gameCanvas");\nconst input = createInput(canvas);\nif (input.justPressed.E || input.key.w) input.reset();\n',
    });
    expect((await misfits(dir)).sort()).toEqual([
      'index.html imports initGame from js/main.js, which exports: (none).',
      'js/main.js imports KEYS from js/input.js, which exports: createInput.',
      'js/main.js looks up the element "gameCanvas", but index.html has the ids: gl.',
      "js/main.js uses input.justPressed, but createInput() in js/input.js returns: key, rightDown, reset.",
    ]);
  });

  it("says nothing about what fits, or can't be known", async () => {
    const dir = await project({
      "index.html": '<div id="a"></div><script type="module" src="js/main.js"></script>',
      "js/lib.js": "const V = Object.freeze({ add() {}, sub() {} });\nexport { V as Vec };\nexport default class A {}\nexport const open = { ...globalThis };\nexport let later = {};\nlater.x = 1;\nexport const reg = { a: 1 };\nfor (const k of ['b']) reg[k] = 1;\nexport const more = { a: 1 };\nObject.assign(more, globalThis);\nexport function maybe(x) { if (x) return fetch(x); return { a: 1 }; }\n",
      "js/all.js": 'export * from "./lib.js";\nexport * as ns from "./lib.js";\n',
      "js/cjs.js": "exports.thing = 1;\n",
      "js/jsx.js": "export const C = () => <div/>;",
      "js/main.js": [
        'import D, { Vec, open, later, maybe, reg, more } from "./lib.js";',
        'import { Vec as V2, ns } from "./all.js";',
        'import { thing } from "./cjs.js";',
        'import { whatever } from "./jsx.js";',
        'import data from "./data.json"; import ts from "./x.ts"; import r from "react";',
        "Vec.add(); open.anything; later.y; reg.b; more.c; V2.sub(); Vec.toString();",
        "const m = maybe(1); m.b;",
        "function f(Vec) { return Vec.nope; }",
        'document.getElementById("a"); document.getElementById("b")?.focus();',
        'const el = document.createElement("i"); el.id = "c"; document.querySelector("#c"); document.body.innerHTML = `<p id="d"></p>`; document.getElementById("d");',
      ].join("\n"),
    });
    expect(await misfits(dir)).toEqual([]);
  });

  it("after a write, reports only that file's mismatches, and doesn't mind files still to be written", async () => {
    const dir = await project({ "a.js": 'import { x } from "./later.js";\nimport { y } from "./b.js";\n', "b.js": "export const z = 1;\n" });
    expect(await fitNote(dir, path.join(dir, "a.js"))).toBe("\nDoesn't fit the other files:\n- a.js imports y from b.js, which exports: z.");
    expect(await fitNote(dir, path.join(dir, "b.js"))).toContain("a.js imports y from b.js"); // the other side of it too
    expect(await misfits(dir)).toContain("a.js imports ./later.js, which doesn't exist.");
    expect(await fitNote(dir, path.join(dir, "notes.md"))).toBe("");
    const ok = await project({ "a.js": 'import { z } from "./b.js";\n', "b.js": "export const z = 1;\n" });
    expect(await fitNote(ok, path.join(ok, "a.js"))).toBe("");
  });

  it("says so about a file that doesn't parse, instead of staying silent", async () => {
    const dir = await project({ "a.js": 'import { b } from "./b.js";\nif (!b) { return; }\n', "b.js": "export const c = 1;\n", "m.js": 'import { d } from "./a.js";\n' });
    const all = await misfits(dir);
    expect(all).toEqual(expect.arrayContaining([expect.stringMatching(/^a\.js doesn't parse \(line 2: 'return' outside of function — if \(!b\)/)]));
    expect(await fitNote(dir, path.join(dir, "m.js"))).toContain("m.js imports from a.js, which doesn't parse");
  });

  it("finds names that are used but defined nowhere, with the file that exports them", async () => {
    const dir = await project({
      "a.js": 'import { x } from "./b.js";\nexport function go(state) {\n  const inner = 1;\n  step(state, x);\n  return inner;\n}\nexport const late = () => inner + other;\n',
      "b.js": "export const x = 1;\nexport function step(s) {}\n",
    });
    expect(await misfits(dir)).toEqual(["a.js uses step (line 4), not defined or imported there; b.js exports it.", "a.js uses inner (line 7), other (line 7), not defined or imported there."]);
    expect(await fitNote(dir, path.join(dir, "a.js"))).toContain("b.js exports it");
    expect(await fitNote(dir, path.join(dir, "b.js"))).toBe("");
  });

  it("leaves alone every way a name can be there", async () => {
    const dir = await project({
      "index.html": '<div id="hud"></div><script>var plain = 1; function helper() {}</script><script type="module" src="m.js"></script>',
      "m.js": [
        'import D, * as ns from "./n.js"; import { a as b } from "./n.js";',
        "hud.textContent = plain; helper(); window.made = 1; made; globalThis['also'] = 1; also;",
        "function f({ p = q2, ...rest } = {}, [h, , ...t] = [], ...more) { var q2 = 1; return [p, rest, h, t, more, arguments, hoisted, later()]; var hoisted; }",
        "function later() { return later; }",
        "const g = function self2() { return self2; }, k = class K { static s = K; #priv = 1; m() { return this.#priv + super.x; } static { const z = 1; z; } };",
        "for (const i of [1]) i; for (let j = 0; j < 1; j++) j; for (const key in {}) key; try { f(); } catch ({ message }) { message; } try {} catch { }",
        "outer: for (;;) { break outer; } switch (b) { case 1: { let s1 = 1; s1; } default: let s2; s2; }",
        "const o = { b, short() {}, [b]: 1, get v() { return 1; }, label: 1 }; o.anything.at.all; ({ x: o.y, ...o.z } = o); [o.w = b] = [];",
        "if (typeof Maybe !== 'undefined') Maybe.run(); import.meta.url; new.target2; export { g as default, k };".replace("new.target2; ", ""),
        "const { c1: { c2 = b }, ...c3 } = o; c2; c3; D; ns.x; async function* ag() { for await (const x of []) yield x; } ag; async () => await import('./n.js');",
        "new AudioContext(); requestAnimationFrame(f); addEventListener('x', f); process.env; performance.now(); new Float32Array(1); structuredClone(o); __BUILD__; document; localStorage; devicePixelRatio;",
        "let late; late = 1; export let exp = 1; exp = 2; export function ef() { return ef; } export class EC extends k {} `t${b}`; b?.c; b ?? o; g`x`;",
      ].join("\n"),
      "n.js": "export const a = 1; export default 1;\n",
    });
    expect(await misfits(dir)).toEqual([]);
    const cdn = await project({ "index.html": '<script src="https://cdn.x/three.js"></script>', "m.js": "export const s = new THREE.Scene();\n" });
    expect(await misfits(cdn)).toEqual([]);
    const cjs = await project({ "s.js": "const a = require('a');\nwhatever();\n" });
    expect(await misfits(cjs)).toEqual([]); // not a module: names may come from anywhere
  });

  it("finds a module loaded as a plain script", async () => {
    const files = { "a.js": 'import { b } from "./b.js";\nb();\n', "b.js": "export function b() {}\n", "plain.js": "var x = 1;\n" };
    const dir = await project({ ...files, "index.html": '<script src="plain.js"></script><script src="a.js"></script>' });
    expect(await misfits(dir)).toEqual(['index.html loads a.js as a plain script, but it uses import or export: the script tag needs type="module".']);
    expect(await fitNote(dir, path.join(dir, "a.js"))).toContain("plain script");
    const ok = await project({ ...files, "index.html": '<script src="plain.js"></script><script type="module" src="./a.js"></script>' });
    expect(await misfits(ok)).toEqual([]);
  });

  it("sees a change made outside its own tools", async () => {
    const dir = await project({ "a.js": 'import { x } from "./b.js";\n', "b.js": "export const x = 1;\n" });
    expect(await misfits(dir)).toEqual([]);
    await fs.writeFile(path.join(dir, "b.js"), "export const other = 12345;\n");
    expect(await misfits(dir)).toHaveLength(1);
  });
});

function scripted(rounds: StreamEvent[][]): Provider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    id: "scripted",
    requests,
    async *chat(req) {
      requests.push(structuredClone({ ...req, signal: undefined }));
      yield* rounds.shift() ?? [{ type: "text", text: "Done." } as StreamEvent, { type: "done", stopReason: "end" } as StreamEvent];
    },
    listModels: async () => [],
  };
}
const call = (id: string, name: string, args: Record<string, unknown>): StreamEvent[] => [{ type: "tool_call", call: { id, name, args } }, { type: "done", stopReason: "tool_calls" }];
const say = (text: string): StreamEvent[] => [{ type: "text", text }, { type: "done", stopReason: "end" }];

async function run(rounds: StreamEvent[][], tier: Tier = "standard", memory?: ConversationMemory) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-fit-run-"));
  const provider = scripted(rounds);
  const agent = new Agent({ provider, model: "m", tools: coreTools, cwd: dir, systemPrompt: "s", ask: async () => true, mode: "full-auto", planFirst: false, profile: { tier, textTools: false, thresholds: THRESHOLDS[tier], why: "" }, memory });
  const events: AgentEvent[] = [];
  for await (const ev of agent.run("go")) events.push(ev);
  const nudges = agent.messages.filter((m) => m.role === "user").slice(1).map((m) => m.content);
  return { dir, agent, events, nudges, results: events.flatMap((e) => (e.type === "tool_end" ? [e.result] : [])) };
}

describe("finishing a turn", () => {
  it("asks once about files that don't fit together", async () => {
    const { nudges, events } = await run([
      call("1", "write", { path: "b.js", content: "export const z = 1;\n" }),
      call("2", "write", { path: "a.js", content: 'import { y } from "./b.js";\n' }),
      call("3", "bash", { command: "node -e 1" }),
      say("Done."),
      say("It's fine."),
    ]);
    expect(nudges).toHaveLength(1);
    expect(nudges[0]).toContain("a.js imports y from b.js, which exports: z.");
    expect(events.at(-1)).toMatchObject({ type: "turn_end", reason: "done" });
  });

  it("reminds standard models too (not large ones) when nothing has run since a change, without gating their steps", async () => {
    const rounds = () => [call("1", "write", { path: "a.js", content: "export const a = 1;\n" }), say("Done."), say("Can't be run here.")];
    for (const tier of ["small", "standard"] as Tier[]) expect((await run(rounds(), tier)).nudges, tier).toEqual([expect.stringContaining("nothing has run successfully since")]);
    expect((await run(rounds(), "large")).nudges).toEqual([]);
    const gated = await run([
      call("1", "todo", { steps: [{ text: "s", status: "in_progress" }] }),
      call("2", "write", { path: "a.txt.js", content: "export const a = 1;\n" }),
      call("3", "todo", { steps: [{ text: "s", status: "done" }] }),
      say("Done."),
    ]);
    expect(gated.results.every((r) => !r.isError)).toBe(true);
  });

  it("leaves turns alone that changed no code, and asks nothing about old mismatches", async () => {
    const r = await run([call("1", "write", { path: "notes.md", content: "hi" }), say("Done.")]);
    expect(r.nudges).toEqual([]);
  });
});

describe("a note standing for cleared text, copied into a file", () => {
  it("is refused, with where the real text is; text that only mentions one is not", async () => {
    const memory = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 32768 });
    const stand = "[712 characters, cleared to save space; recall m2 shows them]";
    const { dir, results } = await run(
      [
        call("1", "write", { path: "t.js", content: "export const real = 1;\n" }),
        call("2", "write", { path: "t.js", content: stand }),
        call("3", "edit", { path: "t.js", old_text: "export const real = 1;", new_text: `a();\n  [read output cleared to save space (3 lines). recall id m3 shows it, or run the call again.]\n` }),
        call("4", "write", { path: "x.js", content: `const s = "${stand}";\nexport { s };\n` }),
        call("5", "write", { path: "y.js", content: "// nothing\n[712 characters, cleared to save space; recall m999 shows them]" }),
        call("6", "bash", { command: `cat > z.txt <<'E'\n${stand}\nE` }),
      ],
      "standard",
      memory,
    );
    expect(results.map((r) => !!r.isError)).toEqual([false, true, true, false, false, true]);
    expect(results[1]!.content).toMatch(/Nothing was changed.*Read t\.js.*open m2 with recall/s);
    expect(await fs.readFile(path.join(dir, "t.js"), "utf8")).toBe("export const real = 1;\n");
  });

  it("covers every stand-in memory itself makes", () => {
    const mem = new ConversationMemory({ systemPrompt: "s", policy: { ...POLICIES.small, maxResultShare: 0.12 }, contextWindow: 4096 });
    mem.beginTurn("go");
    for (let i = 0; i < 4; i++) {
      mem.add({ role: "assistant", content: "", toolCalls: [{ id: `c${i}`, name: "write", args: { path: "f", content: "x".repeat(900) } }] });
      mem.add({ role: "tool", toolCallId: `c${i}`, toolName: "read", content: "line\n".repeat(i === 3 ? 900 : 400) });
    }
    const ctx = mem.context();
    const arg = "[900 characters, cleared to save space; recall m2 shows them]"; // as conversations from before have it
    const stubbed = ctx.find((m) => m.role === "tool")!.content;
    const clipped = ctx.filter((m) => m.role === "tool").at(-1)!.content;
    for (const t of [arg, stubbed, clipped]) expect(mem.copiedStandIn({ content: t }), String(t).slice(0, 80)).toMatch(/^m\d+$/);
  });
});
