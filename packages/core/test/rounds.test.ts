// What a model that goes the same round again and again is shown, and what it is told about the files it made.
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { THRESHOLDS } from "../src/adapt/profile.ts";
import type { PageCheck } from "../src/browser/check.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { endedItself } from "../src/tools/background.ts";
import { syntaxNote } from "../src/tools/checks.ts";
import { misfits } from "../src/tools/fit.ts";
import { coreTools } from "../src/tools/index.ts";
import { FileWatch } from "../src/tools/watch.ts";

const dir = () => fs.mkdtemp(path.join(os.tmpdir(), "athena-rounds-"));
const use = (name: string, args: object, id: string): StreamEvent[] => [{ type: "thinking", text: `Let me do it ${id}.` }, { type: "tool_call", call: { id, name, args: args as Record<string, unknown> } }, { type: "done", stopReason: "tool_calls" }];
const say = (t: string): StreamEvent[] => [{ type: "text", text: t }, { type: "done", stopReason: "end" }];

async function run(rounds: StreamEvent[][], opts: { runPage?: () => Promise<PageCheck>; files?: Record<string, string> } = {}) {
  const cwd = await dir();
  for (const [f, t] of Object.entries(opts.files ?? {})) await fs.writeFile(path.join(cwd, f), t);
  const sent: { role: string; content: string }[][] = [];
  const provider: Provider = {
    id: "s",
    async *chat(req) {
      sent.push(structuredClone(req.messages) as { role: string; content: string }[]);
      yield* rounds.shift() ?? say("Done.");
    },
    listModels: async () => [],
  };
  const page = { name: "run_page", description: "", readOnly: true, parameters: { type: "object" as const, properties: {} }, run: async () => ({ content: "fine" }) };
  const agent = new Agent({ provider, model: "m", tools: [...coreTools, page], cwd, systemPrompt: "s", ask: async () => true, mode: "full-auto", profile: { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "" }, ...(opts.runPage ? { runPage: opts.runPage, pageTarget: () => ({ page: "index.html" }) } : {}) });
  const events: AgentEvent[] = [];
  for await (const ev of agent.run("go")) events.push(ev);
  return { sent, events, all: agent.messages };
}

describe("the same round again and again", () => {
  const same = (id: string) => use("bash", { command: "printf 'const a = {{ 1' > a.js; echo Done" }, id);
  it("is shown once, with how often it was made and how things are; the record keeps all", async () => {
    const no = { verdict: "no", faults: [{ kind: "error", text: "broken" }], report: "It doesn't work: broken" } as PageCheck;
    const r = await run([same("1"), same("2"), same("3"), same("4"), say("It is the braces.")], { runPage: async () => no });
    const bash = (n: number) => r.sent[n]!.filter((m) => m.role === "tool" && m.content.includes("Done"));
    expect(bash(2)).toHaveLength(2);
    expect(bash(3)).toHaveLength(3); // the first one changed the file: not the same result as the next two
    expect(bash(4)).toHaveLength(2);
    expect(bash(4)[1]!.content).toMatch(/has been made 3 times in a row.*\[How the page runs with the files as they are now: It doesn't work: broken\]/s);
    expect(bash(4)[1]!.content).toContain("with the same content as before, so nothing changed");
    expect(r.all.filter((m) => m.role === "tool" && m.content.includes("Done"))).toHaveLength(4);
    expect(r.events.filter((e) => e.type === "notice" && /same call 3 times/.test(e.text))).toHaveLength(1);
    // Every call that is shown has its result, and the other way round.
    const calls = r.sent[4]!.flatMap((m) => ((m as { toolCalls?: { id: string }[] }).toolCalls ?? []).map((c) => c.id));
    expect(calls).toEqual(r.sent[4]!.filter((m) => m.role === "tool").map((m) => (m as unknown as { toolCallId: string }).toolCallId));
  });
  it("numbers that go up don't make it another one; another command, or another result, does", async () => {
    const tick = (id: string) => use("bash", { command: "echo $(( $(cat n 2>/dev/null || echo 0) + 1 )) | tee n" }, id);
    const up = await run([tick("1"), tick("2"), tick("3"), say("ok")]);
    expect(up.sent[3]!.at(-1)!.content).toContain("made 3 times");
    const other = await run([use("bash", { command: "echo a" }, "1"), use("bash", { command: "echo b" }, "2"), use("bash", { command: "echo a" }, "3"), say("ok")]);
    expect(JSON.stringify(other.sent)).not.toContain("times in a row");
  });
});

describe("a run of the page that a change overtakes", () => {
  it("is still told, as what was before it", async () => {
    let n = 0;
    const r = await run([use("write", { path: "a.js", content: "export const a = 1;\n" }, "1"), use("bash", { command: "sleep 0.3; echo hm" }, "2"), use("write", { path: "a.js", content: "export const a = 2;\n" }, "3"), say("x"), say("y")], {
      runPage: async () => {
        const i = ++n;
        await new Promise((res) => setTimeout(res, i === 2 ? 250 : 20));
        return { verdict: "no", faults: [{ kind: "error", text: `fault ${"abc"[i % 3]}` }], report: `run ${i}` } as PageCheck;
      },
    });
    const results = r.all.filter((m) => m.role === "tool").map((m) => m.content);
    expect(results.join("\n")).toMatch(/with the files as they (are now|were before this call)\. run 2/);
    const quick = await run([use("write", { path: "a.js", content: "export const a = 1;\n" }, "1"), [{ type: "thinking", text: "hm" }, ...use("write", { path: "a.js", content: "export const a = 2;\n" }, "2")], say("x"), say("y")], { runPage: async () => ({ verdict: "no", faults: [{ kind: "error", text: "f" + (++n % 2 ? "a" : "b") }], report: `run ${n}` }) as PageCheck });
    expect(quick.all.filter((m) => m.role === "tool").length).toBeGreaterThan(1);
  });
});

describe("scripts written in a page", () => {
  it("are checked, with the page's line", async () => {
    const d = await dir();
    const html = '<!-- a\ncomment <script>{{</script> -->\n<script type="application/json">{"a": 1}</script>\n<script>\nconst a = 1;\ncreate() {\n}\n</script>\n';
    await fs.writeFile(path.join(d, "index.html"), html);
    expect(await syntaxNote(path.join(d, "index.html"), d)).toMatch(/Syntax check FAILED: line 6: .*create\(\) \{/);
    expect(await misfits(d)).toEqual([expect.stringMatching(/^A script in index\.html doesn't parse \(line 6: .*\), so none of it runs\.$/)]);
    await fs.writeFile(path.join(d, "index.html"), "<script>with (Math) { var x = abs(-1); }</script><script type=module>import './a.js';</script>");
    expect(await syntaxNote(path.join(d, "index.html"), d)).toContain("passed");
    await fs.writeFile(path.join(d, "index.html"), "<p>no scripts</p>");
    expect(await syntaxNote(path.join(d, "index.html"), d)).toBe("");
  });
});

describe("the same thing written again", () => {
  it("isn't a change, after the first time", async () => {
    const d = await dir();
    const f = path.join(d, "a.js");
    await fs.writeFile(f, "0");
    const w = new FileWatch(d);
    await w.start();
    const put = async (t: string, at: number) => {
      await fs.writeFile(f, t);
      await fs.utimes(f, new Date(), new Date(Date.now() + at));
      return w.changes();
    };
    expect(await put("1", 1000)).toMatchObject({ changed: [f], same: [] });
    expect(await put("1", 2000)).toMatchObject({ changed: [], same: [f] });
    expect(await put("2", 3000)).toMatchObject({ changed: [f], same: [] });
    expect(await put("1", 4000)).toMatchObject({ changed: [f], same: [] });
  });
});

it("a command whose pkill -f ended its own shell says so", () => {
  expect(endedItself('pkill -f "node server.js"; node server.js &', "SIGTERM")).toContain("nothing after the pkill was run");
  expect(endedItself("pkill node; sleep 1", "SIGTERM")).toBe("");
  expect(endedItself('pkill -f "node server.js"', 0)).toBe("");
});
