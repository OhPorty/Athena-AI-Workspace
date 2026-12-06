import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { THRESHOLDS } from "../src/adapt/profile.ts";
import type { PageCheck } from "../src/browser/check.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { BackgroundJobs } from "../src/tools/background.ts";
import { coreTools } from "../src/tools/index.ts";
import { bashTool } from "../src/tools/shell.ts";
import type { Tool, ToolContext } from "../src/tools/types.ts";
import { FileWatch } from "../src/tools/watch.ts";

const tmp = (n: string) => fs.mkdtemp(path.join(os.tmpdir(), `athena-${n}-`));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("watching a project's files", () => {
  it("sees code changed, made and deleted since it last looked; not other files, nor what is installed or built", async () => {
    const dir = await tmp("watch");
    await fs.mkdir(path.join(dir, "js"));
    await fs.mkdir(path.join(dir, "node_modules"));
    for (const f of ["js/a.js", "b.py", "gone.ts"]) await fs.writeFile(path.join(dir, f), "1");
    const w = new FileWatch(dir);
    expect(await w.changes()).toEqual({ changed: [], deleted: [], same: [] }); // not started
    await w.start();
    await sleep(15);
    await fs.writeFile(path.join(dir, "js/a.js"), "22");
    await fs.writeFile(path.join(dir, "new.html"), "x");
    for (const f of ["node_modules/x.js", "notes.md", "data.json", ".hidden.js.swp"]) await fs.writeFile(path.join(dir, f), "x");
    await fs.rm(path.join(dir, "gone.ts"));
    const c = await w.changes();
    expect(c.changed.map((p) => path.relative(dir, p)).sort()).toEqual(["js/a.js", "new.html"]);
    expect(c.deleted.map((p) => path.relative(dir, p))).toEqual(["gone.ts"]);
    expect(await w.changes()).toEqual({ changed: [], deleted: [], same: [] });
  });
});

describe("files changed by a command", () => {
  type Round = [string, Record<string, unknown>] | string;
  async function run(files: Record<string, string>, rounds: Round[], opts: { pages?: Partial<PageCheck>[]; local?: boolean; tools?: Tool[]; tier?: "small" | "standard" } = {}) {
    const cwd = await tmp("cmd");
    for (const [f, t] of Object.entries(files)) await fs.writeFile(path.join(cwd, f), t);
    let n = 0;
    let ran = 0;
    const provider: Provider = {
      id: "s",
      async *chat(): AsyncIterable<StreamEvent> {
        const r = rounds[n++] ?? "Done.";
        if (typeof r === "string") yield { type: "text", text: r };
        else yield { type: "tool_call", call: { id: `c${n}`, name: r[0], args: r[1] } };
        yield { type: "done", stopReason: typeof r === "string" ? "end" : "tool_calls" };
      },
      listModels: async () => [],
    };
    const tier = opts.tier ?? "standard";
    const agent = new Agent({
      provider, model: "m", tools: opts.tools ?? coreTools, cwd, systemPrompt: "s", ask: async () => true, mode: "full-auto", planFirst: false, showWrittenPages: opts.local ?? true,
      profile: { tier, textTools: false, thresholds: THRESHOLDS[tier], why: "" },
      runPage: opts.pages ? async () => (ran++, opts.pages!.shift() as PageCheck) : undefined,
    });
    const events: AgentEvent[] = [];
    for await (const ev of agent.run("go")) events.push(ev);
    agent.close();
    return {
      cwd, ran, events, results: events.flatMap((e) => (e.type === "tool_end" ? [e.result] : [])), pages: events.flatMap((e) => (e.type === "page" ? [e.path] : [])),
      nudges: agent.messages.filter((m) => m.role === "user").slice(1).map((m) => m.content),
    };
  }
  const script = (file: string, text: string) => `cat > /tmp/athena-fix-$$.cjs <<'FIX'\nrequire("fs").writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(text)});\nFIX\nnode /tmp/athena-fix-$$.cjs; rm -f /tmp/athena-fix-$$.cjs`;

  it("are checked like an edit: what happened, with a script that rewrote the game", async () => {
    const r = await run({ "game.js": "export const a = 1;\n", "app.js": 'import { a } from "./game.js";\nconsole.log(a);\n' }, [["bash", { command: script("app.js", 'import { b } from "./game.js";\nb(step);\n') }], ["bash", { command: script("app.js", "export const x = (1;\n") }], ["bash", { command: script("app.js", 'import { a } from "./game.js";\nconsole.log(a + 1);\n') }], "Done.", "ok", "ok"]);
    expect(r.results[0]!.content).toMatch(/\[This changed app\.js\. There is a problem to fix:\napp\.js: Doesn't fit the other files:/);
    expect(r.results[0]!.content).toContain("app.js imports b from game.js, which exports: a.");
    expect(r.results[0]!.content).toContain("uses step (line 2), not defined or imported there");
    expect(r.results[1]!.content).toContain("Syntax check FAILED: line 1");
    expect(r.results[2]!.content).toContain("[This changed app.js. No problems found.]");
  });

  it("make the page be run and shown before the turn ends, and be asked about if nothing has run since", async () => {
    const bad: Partial<PageCheck> = { verdict: "no", faults: [{ kind: "error", text: "aspect" }], report: "It doesn't work: aspect" };
    const r = await run({ "index.html": "<p>1</p>" }, [["bash", { command: script("app.js", "let a = 1;\nconsole.log(a);\n") }], ["bash", { command: "echo '<p>2</p>' > index.html" }], "Done.", "It doesn't work."], { pages: [bad] });
    expect(r.ran).toBe(1);
    expect(r.nudges.some((n) => n.includes("It doesn't work: aspect"))).toBe(true);
    expect(r.pages).toEqual(["index.html"]);
    // The command that changed it isn't the run that shows it works.
    const py = await run({ "a.py": "x = 1\n" }, [["bash", { command: "sed -i s/1/2/ a.py" }], "Done.", "ok"]);
    expect(py.nudges).toEqual([expect.stringContaining("You changed a.py and nothing has run successfully since")]);
    const then = await run({ "a.py": "x = 1\n" }, [["bash", { command: "sed -i s/1/2/ a.py" }], ["bash", { command: "python3 a.py" }], "Done."]);
    expect(then.nudges).toEqual([]);
  });

  it("are noticed at the end when a background command or a helper changed them", async () => {
    const helper: Tool = { name: "task", description: "", readOnly: false, parameters: { type: "object", properties: {} }, run: async (_a, ctx) => (await fs.writeFile(path.join(ctx.cwd, "made.js"), 'import { x } from "./none.js";\nx();\n'), { content: "helper done" }) };
    const r = await run({ "none.js": "export const y = 1;\n" }, [["task", {}], "Done.", "ok", "ok"], { tools: [...coreTools, helper] });
    expect(r.results[0]!.content).toContain("made.js imports x from none.js");
    // Nothing that could have noticed runs after it: only the look at the end does.
    const wait: Tool = { name: "wait", description: "", readOnly: true, parameters: { type: "object", properties: {} }, run: async () => (await sleep(1800), { content: "waited" }) };
    const bg = await run({ "b.js": "export const y = 1;\n" }, [["bash", { command: `(sleep 0.7; ${script("late.js", 'import { x } from "./b.js";\nx();\n')}) & echo started` }], ["wait", {}], "Done.", "ok", "ok"], { tools: [...coreTools, wait] });
    expect(bg.results[0]!.content).not.toContain("late.js imports");
    expect(bg.nudges.join("\n")).toContain("late.js imports x from b.js");
  });

  it("say nothing for commands that change no code, write and edit (they check themselves), or another computer's folder", async () => {
    const r = await run({ "a.js": "export const a = 1;\n" }, [["bash", { command: "mkdir -p x && echo hi > x/notes.txt" }], ["read", { path: "a.js" }], ["edit", { path: "a.js", old_text: "1", new_text: "2" }], ["bash", { command: "node --check a.js; touch x/y" }], "Done."]);
    expect(r.results.map((x) => /\[This changed/.test(x.content))).toEqual([false, false, false, false]);
    expect(r.nudges).toEqual([]);
    const far = await run({ "a.js": "1" }, [["bash", { command: "echo 2 > a.js" }], "Done.", "ok"], { local: false });
    expect(far.results[0]!.content).not.toContain("[This changed");
  });
});

describe("commands that leave something running", () => {
  const make = async () => {
    const background = new BackgroundJobs();
    const ctx = { cwd: await tmp("bg"), readFiles: new Map(), allowedRoots: [], ask: async () => true, background } as unknown as ToolContext;
    return { background, run: (command: string, timeout_ms = 15_000) => bashTool.run({ command, timeout_ms }, ctx) };
  };
  const server = (say: string) => `node -e 'const s = require("http").createServer((q, r) => r.end("hi")).listen(0, () => console.log("${say} " + s.address().port))'`;

  it("return at once, and what they started is still there afterwards, until it is stopped", async () => {
    const { background, run } = await make();
    const t = Date.now();
    const r = await run(`${server("up")} & sleep 0.7; echo done`);
    expect(Date.now() - t).toBeLessThan(5000);
    expect(r.isError).toBeFalsy();
    expect(r.content).toMatch(/up \d+\ndone\n\[Something it started is still running, as bg1/);
    const port = r.content.match(/up (\d+)/)![1];
    expect((await run(`curl -s localhost:${port}`)).content).toBe("hi");
    expect(background.list()).toContain("bg1: running");
    background.kill("bg1");
    await sleep(400);
    expect((await run(`curl -s localhost:${port}`)).isError).toBe(true);
    const failed = await run("sleep 20 & exit 3");
    expect(failed).toMatchObject({ isError: true, content: expect.stringMatching(/\[Exit code 3\]\n\[Something it started is still running/) });
    background.stopAll();
  });

  it("a server in the foreground moves to the background; a quiet command that serves nothing doesn't", { timeout: 20_000 }, async () => {
    const { background, run } = await make();
    const t = Date.now();
    const r = await run(server("serving"));
    expect(r.content).toMatch(/serving (\d+)\n\[It is serving on port \1 and goes on as bg1/);
    expect(Date.now() - t).toBeLessThan(9000);
    expect((await run("echo a; sleep 4; echo b")).content).toBe("a\nb");
    expect(await run("sleep 30", 1500)).toMatchObject({ isError: true, content: expect.stringContaining("Timed out after 1.5s") });
    background.stopAll();
  });
});
