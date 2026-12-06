import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { THRESHOLDS } from "../src/adapt/profile.ts";
import type { PageCheck } from "../src/browser/check.ts";
import { browserSetup } from "../src/browser/jail.ts";
import { CheckBook, makeChecksTool, parseChecks, runnable, type BookState } from "../src/checks/book.ts";
import { describeChecks, reason, runChecks, together } from "../src/checks/run.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import { MemoryStore } from "../src/memory/store.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { coreTools } from "../src/tools/index.ts";
import type { ToolContext } from "../src/tools/types.ts";

const found = browserSetup();
const setup = "program" in found ? found : undefined;
const real = describe.skipIf(!setup);

async function project(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-checks-"));
  for (const [f, t] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await fs.writeFile(path.join(dir, f), t);
  }
  return dir;
}
const SIM = (by: string) => ({ "js/sim.js": `export const make = () => ({ x: 0 });\nexport function step(s, dt) {\n  s.x += ${by};\n  if (s.x > 99) s.route.length;\n}\nexport const save = (s) => localStorage.setItem("s", JSON.stringify(s));\nexport const load = () => JSON.parse(localStorage.getItem("s"));\n` });
const CHECK = { says: "The train gets there within a minute", code: 'import { make, step } from "./js/sim.js";\nconst s = make();\nfor (let i = 0; i < 60; i++) step(s, 1);\nassert.ok(s.x >= 30, `after a minute it is at ${s.x}`);\n' };

real("a check", { timeout: 60_000 }, () => {
  const one = async (code: string, files = SIM("dt")) => (await runChecks(setup!, await project(files), [{ says: "x", code }]))[0]!;
  it("holds for a right program, and says what a wrong one did instead", async () => {
    expect(await one(CHECK.code)).toEqual({ says: "x", state: "holds", why: "" });
    expect(await one(CHECK.code, SIM("0.1"))).toMatchObject({ state: "fails", why: expect.stringMatching(/^after a minute it is at 5\.9+\d*$/) });
    expect(await one(`${CHECK.code}import { save, load } from "./js/sim.js"; save(s); assert.deepEqual(load(), s);`)).toMatchObject({ state: "holds" });
  });
  it("an error in the program is its failure, with the place; one in the check is the check's", async () => {
    expect(await one(CHECK.code, SIM("50"))).toMatchObject({ state: "fails", why: expect.stringMatching(/Cannot read properties of undefined.*\(js\/sim\.js:4\)$/) });
    expect(await one('import { nope } from "./js/sim.js"; assert.ok(nope);')).toMatchObject({ state: "broken", why: expect.stringContaining("nope") });
    expect(await one('import { make } from "./js/other.js"; assert.ok(make);')).toMatchObject({ state: "broken" });
    expect(await one("assert.ok(thing.x);")).toMatchObject({ state: "broken", why: expect.stringContaining("thing is not defined") });
    expect(await one("assert.ok(1")).toMatchObject({ state: "broken" });
    expect(await one("console.log('fine');")).toMatchObject({ state: "broken", why: expect.stringContaining("asserts nothing") });
    expect(await one('import { make } from "./js/sim.js"; assert.ok(make().route.length);')).toMatchObject({ state: "fails" }); // what the program gave
    expect(await one('import { make } from "./js/sim.js"; assert.ok(make);', { "js/sim.js": "export const make = (;" })).toMatchObject({ state: "fails", why: expect.stringContaining("js/sim.js:1") });
  });
  it("that doesn't end is ended, and one that waits for nothing says so; nothing is changed or reached", async () => {
    expect(await one("assert.ok(1); await new Promise(() => {});")).toMatchObject({ state: "fails", why: expect.stringContaining("never comes") });
    expect(await one("assert.ok(1); for (;;);")).toMatchObject({ state: "fails", why: expect.stringContaining("15 seconds") });
    expect(await one('import fs from "node:fs"; assert.throws(() => fs.writeFileSync("js/sim.js", "x"), /EROFS/); assert.throws(() => fs.readdirSync("/home"), /ENOENT/); await assert.rejects(fetch("http://1.1.1.1/", { signal: AbortSignal.timeout(1500) }));')).toMatchObject({ state: "holds" });
    expect(await runChecks(setup!, await project(SIM("dt")), [CHECK], AbortSignal.abort())).toEqual([]);
  });
});

describe("what is said about checks", () => {
  const results = [{ says: "A", state: "holds", why: "" }, { says: "B", state: "fails", why: "it was 3" }, { says: "C", state: "broken", why: "no such export" }, { says: "D", state: "holds", why: "" }] as const;
  const checks = [{ says: "A", code: "", failedOnce: true }, { says: "B", code: "" }, { says: "C", code: "" }, { says: "D", code: "" }];
  it("failures come first; one never seen to fail is called that", () => {
    const lines = describeChecks([...results], checks).split("\n");
    expect(lines[0]).toContain("2 of 4 hold");
    expect(lines[1]).toBe("- Doesn't hold: B: it was 3");
    expect(lines[2]).toContain("Couldn't be checked");
    expect(lines.at(-1)).toContain("Never seen to fail, so these may prove nothing: D)");
  });
  it("a page that runs but breaks a promise doesn't work; without a page the checks are the run", () => {
    const told = () => {};
    const page = { verdict: "yes", faults: [], report: "It ran", told, screen: "x" } as PageCheck;
    expect(together(page, [...results], checks)).toMatchObject({ verdict: "no", screen: "x", told, faults: [{ kind: "check", text: "B: it was 3" }], report: expect.stringMatching(/^Checks of.*It ran$/s) });
    expect(together({ ...page, verdict: "no", report: "It broke" }, [...results], checks)!.report).toMatch(/^It broke\nChecks of/);
    expect(together(undefined, [results[0]], checks)).toMatchObject({ verdict: "yes" });
    expect(together(undefined, [results[2]], checks)).toMatchObject({ verdict: "unknown" });
    expect(together(page, [], checks)).toBe(page);
    expect(together(page, [results[0]], checks)!.verdict).toBe("yes");
  });
  it("an assertion's text may have several lines", () => {
    expect(reason("node:internal\n\nAssertionError [ERR_ASSERTION]: Expected values to be equal:\n\n1 !== 2\n\n    at file:///ws/[eval1]:4:8\n").why).toBe("Expected values to be equal: 1 !== 2");
  });
  it("are read from a reply", () => {
    expect(parseChecks("Sure.\n\n## 1. Trains **stop**.\n```js\nassert.ok(1);\n```\n### Save works\n\n```javascript\nassert.ok(2);\n```\n## no code\ntext")).toEqual([{ says: "Trains stop", code: "assert.ok(1);\n" }, { says: "Save works", code: "assert.ok(2);\n" }]);
    expect(parseChecks("none")).toEqual([]);
  });
});

it("only scripts that offer functions and leave the page alone can be run by themselves", async () => {
  const d = await project({ ...SIM("dt"), "js/ui.js": "export function draw() { document.title = 'x'; }", "js/main.js": "import './ui.js';", "js/data.js": "export const A = 1;", "js/broken.js": "export function (", "node_modules/x/i.js": "export function y() {}", "a.test.js": "export function t() {}" });
  expect((await runnable(d)).map((f) => f.path)).toEqual(["js/sim.js"]);
});

real("the checks of a conversation", { timeout: 60_000 }, () => {
  const REQUEST = "I want a train that gets to its station within a minute. ".repeat(4);
  const good = `## ${CHECK.says}\n\`\`\`js\n${CHECK.code}\`\`\`\n`;
  async function book(files: Record<string, string>, saved?: BookState) {
    const kept: BookState[] = [];
    const b = new CheckBook(setup!, await project(files), saved, (s) => kept.push(structuredClone(s)));
    return { b, kept };
  }
  it("are written once, when enough was asked for and there is something to run", async () => {
    const { b, kept } = await book(SIM("0.1"));
    expect(await b.wanted("Fix it")).toBe(false);
    expect(await b.wanted(REQUEST)).toBe(true);
    let asked = "";
    expect(await b.write(REQUEST, async (m) => ((asked = m[0]!.content), good))).toEqual([CHECK.says]);
    expect(asked).toContain("gets to its station");
    expect(asked).toContain("export function step(s, dt)");
    expect(b.checks[0]).toMatchObject({ failedOnce: true });
    expect(await b.wanted(REQUEST)).toBe(false);
    expect(kept.at(-1)).toMatchObject({ asked: true, checks: [{ says: CHECK.says }] });
    expect(await (await book({ "index.html": "<p>" })).b.wanted(REQUEST)).toBe(false);
    const none = await book(SIM("dt"));
    expect(await none.b.write(REQUEST, async () => "none")).toEqual([]);
    expect(await none.b.wanted(REQUEST)).toBe(false);
  });
  it("one that doesn't fit the files is put right once, or left out", async () => {
    const bad = good.replace("{ make, step }", "{ make, go }").replace("step(s, 1)", "go(s, 1)");
    const rounds: number[] = [];
    const { b } = await book(SIM("dt"));
    expect(await b.write(REQUEST, async (m) => (rounds.push(m.length), m.length === 1 ? bad : good))).toEqual([CHECK.says]);
    expect(rounds).toEqual([1, 3]);
    expect(await (await book(SIM("dt"))).b.write(REQUEST, async () => bad)).toEqual([]);
  });
  it("the model can run, add, correct and remove them", async () => {
    const { b } = await book(SIM("0.1"), { asked: true, checks: [CHECK] });
    const tool = makeChecksTool(b);
    const go = (args: object) => tool.run(args as Record<string, unknown>, {} as ToolContext);
    expect(await go({ action: "run" })).toMatchObject({ isError: true, content: expect.stringContaining("Doesn't hold") });
    expect(b.checks[0]!.failedOnce).toBe(true);
    expect((await go({ action: "set", says: "It starts at 0", code: 'import { make } from "./js/sim.js"; assert.equal(make().x, 0);' })).content).toContain("1 of 2 hold");
    expect(await go({ action: "remove", says: "nothing like it" })).toMatchObject({ isError: true });
    expect((await go({ action: "remove", says: CHECK.says })).content).toContain("1 of 1 hold");
    expect(await go({ action: "set", says: "x" })).toMatchObject({ isError: true });
  });
  it("stay with the conversation", async () => {
    const store = new MemoryStore(path.join(await project({}), "a.db"));
    const { id } = store.createSession("/w", "m");
    expect(store.checks(id)).toBeUndefined();
    store.setChecks(id, JSON.stringify({ asked: true, checks: [CHECK] }));
    expect(JSON.parse(store.checks(id)!)).toEqual({ asked: true, checks: [CHECK] });
  });
});

describe("in a turn", () => {
  const say = (t: string): StreamEvent[] => [{ type: "text", text: t }, { type: "done", stopReason: "end" }];
  const write: StreamEvent[] = [{ type: "tool_call", call: { id: "w", name: "write", args: { path: "a.js", content: "export const a = 1;\n" } } }, { type: "done", stopReason: "tool_calls" }];
  async function run(when: number[], rounds: StreamEvent[][]) {
    const log: string[] = [];
    let asked = 0;
    const provider: Provider = {
      id: "s",
      async *chat() {
        log.push("model");
        yield* rounds.shift() ?? say("Done.");
      },
      listModels: async () => [],
    };
    const agent = new Agent({
      provider, model: "m", tools: coreTools, cwd: await project({}), systemPrompt: "s", ask: async () => true, mode: "full-auto", profile: { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "" },
      writeChecks: async (said) => (when.includes(asked++) ? async () => (log.push(`checks for ${said}`), ["It moves"]) : undefined),
      runPage: async () => (log.push("run"), { verdict: "yes", faults: [], report: "" }),
    });
    const events: AgentEvent[] = [];
    for await (const ev of agent.run("Make it move.")) events.push(ev);
    return { log, events };
  }
  it("they are written before the model starts, and the person sees what they say", async () => {
    const r = await run([0], [say("ok")]);
    expect(r.log).toEqual(["checks for Make it move.", "model"]);
    expect(r.events.find((e) => e.type === "notice" && e.text.includes("- It moves"))).toBeTruthy();
  });
  it("or before the end, for what was only made in the turn", async () => {
    const r = await run([1], [write, say("Done.")]);
    expect(r.log).toEqual(["model", "model", "checks for Make it move.", "run"]);
  });
});
