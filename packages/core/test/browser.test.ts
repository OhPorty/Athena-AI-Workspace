import { promises as fs } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { THRESHOLDS } from "../src/adapt/profile.ts";
import { checkPage, defaultTarget, faultKey, judge, PageRuns, pictureChange, whatChanged, type PageCheck } from "../src/browser/check.ts";
import { browserSetup, findBrowser, jailArgs, type BrowserSetup, type Job } from "../src/browser/jail.ts";
import { makeRunPageTool } from "../src/browser/tool.ts";
import { Agent, type AgentEvent } from "../src/loop/agent.ts";
import type { Provider, StreamEvent } from "../src/providers/types.ts";
import { coreTools } from "../src/tools/index.ts";
import type { ToolContext } from "../src/tools/types.ts";

const found = browserSetup();
const setup = "program" in found ? found : undefined;
// These open a real browser: on a computer without one (or without bubblewrap) only the rest is tested.
const real = describe.skipIf(!setup);

async function project(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-page-"));
  for (const [f, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await fs.writeFile(path.join(dir, f), text);
  }
  return dir;
}
const check = async (files: Record<string, string>, job: Job = { page: "index.html" }) => checkPage(setup!, await project(files), job);

const GAME = (over: Partial<Record<"vs" | "clear" | "extra", string>> = {}) => ({
  "index.html": '<!doctype html><title>g</title><div id="hud">Health 100</div><canvas id="view" width="320" height="180"></canvas><script type="module" src="js/main.js"></script>',
  "js/main.js": `
import { program } from "./gl.js";
const c = document.getElementById("view");
const gl = c.getContext("webgl2");
const p = program(gl, ${over.vs ?? "`#version 300 es\\nin vec2 a; uniform float x; void main(){ gl_Position = vec4(a + vec2(x, 0.), 0., 1.); }`"}, "#version 300 es\\nprecision highp float; out vec4 o; void main(){ o = vec4(.2,.7,.2,1.); }");
const b = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, b);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-.5,-.5,.5,-.5,0,.5]), gl.STATIC_DRAW);
gl.useProgram(p);
gl.enableVertexAttribArray(0);
gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
const keys = {};
let x = 0;
window.game = { get x() { return x; }, locked: 0 };
addEventListener("keydown", (e) => (keys[e.code] = true));
addEventListener("keyup", (e) => (keys[e.code] = false));
c.addEventListener("click", () => c.requestPointerLock());
document.addEventListener("mousemove", (e) => { if (document.pointerLockElement === c) game.locked += e.movementX; });
function frame() {
  if (keys.KeyW) x = Math.min(0.6, x + 0.03);
  gl.clearColor(${over.clear ?? "0.3, 0.5, 0.9, 1"});
  gl.clear(gl.COLOR_BUFFER_BIT);
  gl.uniform1f(gl.getUniformLocation(p, "x"), x);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  ${over.extra ?? ""}
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
`,
  "js/gl.js": `export function program(gl, vs, fs) {
  const p = gl.createProgram();
  for (const [t, s] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) { const h = gl.createShader(t); gl.shaderSource(h, s); gl.compileShader(h); gl.attachShader(p, h); }
  gl.bindAttribLocation(p, 0, "a");
  gl.linkProgram(p);
  return p;
}`,
});

real("running a page", { timeout: 120_000, concurrent: true }, () => {
  it("plays a working game: what is drawn, what keys and the mouse do, what its state is", async () => {
    const c = await check(GAME(), { page: "index.html", steps: [{ do: "click", target: "#view" }, { do: "key", key: "w", seconds: 1 }, { do: "move", dx: 50, dy: 0 }, { do: "read", expression: "({ x: game.x, locked: game.locked })" }] });
    expect(c.verdict, c.report).toBe("yes");
    expect(c.report).toMatch(/1 canvas, \d+ frames, \d+ draw calls/);
    expect(c.report).toContain("320x180");
    expect(c.report).toContain("pointer locked");
    expect(c.report).toMatch(/- key \(key w, seconds 1\): .*[1-9]\d*% of the picture changed/);
    expect(c.report).toMatch(/- read .*= \{"x":0\.\d+,"locked":50\}/);
    expect(c.report).toContain('Text: "Health 100"');
    expect(c.report).not.toMatch(/looks right|plays right\./);
  });

  it("names what breaks a game: the shader and what was given as its source, the file and line, a missing file or export", async () => {
    const shader = await check(GAME({ vs: "gl.createShader(gl.VERTEX_SHADER)" }));
    expect(shader.verdict).toBe("no");
    expect(shader.report).toContain("the source given starts with: [object WebGLShader]");
    const error = await check(GAME({ extra: "if (!x) state.player.move();" }));
    expect(error.report).toMatch(/Error: ReferenceError: state is not defined \(js\/main\.js:2\d\)/);
    const g = GAME();
    const syntax = await check({ ...g, "js/gl.js": "export function program() { return (1; }" });
    expect(syntax.report).toMatch(/Error: SyntaxError: .* \(js\/gl\.js:1\)/);
    const missing = await check({ "index.html": g["index.html"], "js/main.js": g["js/main.js"] });
    expect(missing.report).toContain("File: js/gl.js answered 404");
    const blank = await check(GAME({ extra: "gl.clear(gl.COLOR_BUFFER_BIT);" }));
    expect(blank.report).toMatch(/the whole picture is one colour \((light )?blue\)/);
  });

  it("says a page is stuck, and lives with one that never stops", async () => {
    const c = await check({ "index.html": "<p>hi</p><script>setTimeout(() => { for (;;); }, 300)</script>" }, { page: "index.html", seconds: 15 });
    expect(c.verdict).toBe("no");
    expect(c.report).toMatch(/Stuck:/);
    const early = await check({ "index.html": "<script>for (;;);</script>" }, { page: "index.html", seconds: 14 });
    expect(early.verdict).toBe("no");
  });

  it("reports what the page prints, and from where, however often", async () => {
    const c = await check(GAME({ extra: "console.log('drawing', x); if (x > 99) console.warn('never');" }));
    expect(c.report).toMatch(/What it printed to the console:\n {2}js\/main\.js:\d+: drawing 0 \(\d+ times; last: drawing 0\.\d+\)/);
    expect((await check(GAME())).report).toContain("It printed nothing to the console.");
    const many = await check({ "index.html": `<script>${Array.from({ length: 40 }, (_, i) => `console.info("line ${i}")`).join("\n")}</script>` });
    expect(many.report).toContain("line 13");
    expect(many.report).not.toContain("line 14");
    expect(many.verdict).toBe("yes");
  });

  it("says what changed since the last run", async () => {
    const dir = await project(GAME());
    const runs = new PageRuns();
    const job = { page: "index.html", steps: [{ do: "wait", seconds: 0.1 }] };
    const first = await runs.run(setup!, dir, job);
    expect(first.report).not.toContain("Since the last run");
    await runs.run(setup!, dir, job);
    expect((await runs.run(setup!, dir, job)).report).not.toContain("Since the last run"); // the model has heard of none yet
    first.told!();
    await new Promise((r) => setTimeout(r, 30));
    expect((await runs.run(setup!, dir, job)).report).toContain("Since the last run (no file changed since): the same faults, and the");
    await fs.writeFile(path.join(dir, "js/main.js"), GAME()["js/main.js"].replace("gl.drawArrays(gl.TRIANGLES, 0, 3);", ""));
    // One that ran in between, unheard, isn't what it is compared with.
    await runs.run(setup!, dir, job);
    await new Promise((r) => setTimeout(r, 30));
    const broken = await runs.run(setup!, dir, job);
    expect(broken.report.split("\n")[1]).toMatch(/^Since the last run \(changed since: js\/main\.js\): draw calls at the start [1-9]\d*, now 0; .*It drew before: one of these changes stopped it\.$/);
  });

  it("uses an ordinary page: fills in, clicks, remembers, and reads the result", async () => {
    const html = `<label>Title <input id="t"></label><button onclick="localStorage.t = t.value; out.textContent = 'Saved ' + localStorage.t">Save</button><p id="out"></p><a href="https://example.com/x.png">x</a><img src="https://example.com/x.png">`;
    const c = await check({ "index.html": html }, { page: "index.html", steps: [{ do: "type", target: "Title", text: "My idea" }, { do: "click", target: "Save" }, { do: "click", target: "Nothing like it" }] });
    expect(c.verdict, c.report).toBe("yes");
    expect(c.report).toContain('text now: "Title Save Saved My idea x"');
    expect(c.report).toMatch(/click \(target Nothing like it\): couldn't/);
    expect(c.report).toContain("There is no network in this check, so whether that works is unknown");
  });

  it("starts the project's own server, and says when it serves nothing", async () => {
    const server = (go: string) => `import http from "node:http";\nimport fs from "node:fs";\nconst s = http.createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end("<title>x</title><p>from the server</p>"); });\n${go}`;
    const ok = await check({ "index.html": "<script></script>", "server.mjs": server("s.listen(4567, () => console.log('up'));") }, { page: "index.html", command: "node server.mjs" });
    expect(ok.report).toContain("from the server");
    const no = await check({ "index.html": "<p>file</p>", "server.mjs": server("console.log('loaded');") }, { page: "index.html", command: "node server.mjs" });
    expect(no.verdict).toBe("no");
    expect(no.report).toMatch(/"node server\.mjs" ended \(exit code 0\) without serving anything\. It said: loaded/);
  });

  it("is locked in: no network, no other files, nothing of Athena's, and nothing in the workspace can be changed", async () => {
    const secret = path.join(os.homedir(), ".athena-jail-test");
    await fs.writeFile(secret, "secret");
    const port = await new Promise<{ n: number; close: () => void; hits: () => number }>((res) => {
      let hits = 0;
      const s = createServer((_q, r) => (hits++, r.end("reached")));
      s.listen(0, "127.0.0.1", () => res({ n: (s.address() as { port: number }).port, close: () => s.close(), hits: () => hits }));
    });
    try {
      process.env.ATHENA_JAIL_TEST = "leak";
      const spy = `
import fs from "node:fs"; import http from "node:http"; import { execSync } from "node:child_process";
const tryIt = (f) => { try { return String(f()).slice(0, 60); } catch (e) { return "no:" + (e.code ?? e.message).slice(0, 30); } };
const reach = await fetch("http://127.0.0.1:${port.n}/").then((r) => r.text(), () => "no");
const net = await fetch("http://1.1.1.1/", { signal: AbortSignal.timeout(1500) }).then(() => "yes", () => "no");
const seen = { home: tryIt(() => fs.readFileSync(${JSON.stringify(secret)}, "utf8")), homes: tryIt(() => fs.readdirSync("/home")), passwd: tryIt(() => fs.readFileSync("/etc/passwd")), run: tryIt(() => fs.readdirSync("/run")), write: tryIt(() => fs.writeFileSync("/ws/hacked", "x")), pw: tryIt(() => fs.writeFileSync("/pw/index.js", "x")), env: process.env.ATHENA_JAIL_TEST ?? "no", procs: tryIt(() => fs.readdirSync("/proc").filter((d) => /^\\d+$/.test(d)).length < 30), reach, net };
http.createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end("<p>" + JSON.stringify(seen).replace(/</g, "") + "</p>"); }).listen(5555);
`;
      const dir = await project({ "index.html": "<script></script>", "server.mjs": spy });
      const c = await checkPage(setup!, dir, { page: "index.html", command: "node server.mjs" });
      const seen = JSON.parse(c.report.match(/(\{"home.*?\})/)![1]!);
      expect(seen).toMatchObject({ home: "no:ENOENT", homes: "no:ENOENT", passwd: "no:ENOENT", run: "no:ENOENT", write: "no:EROFS", pw: "no:EROFS", env: "no", procs: "true", reach: "no", net: "no" });
      expect(port.hits()).toBe(0);
      expect(await fs.readdir(dir)).toEqual(["index.html", "server.mjs"]);
    } finally {
      delete process.env.ATHENA_JAIL_TEST;
      port.close();
      await fs.rm(secret);
    }
  });

  it("says where what is drawn goes, when nothing is to be seen", async () => {
    const away = await check(GAME({ vs: "`#version 300 es\\nin vec2 a; uniform float x; uniform mat4 m; void main(){ gl_Position = m * vec4(a + vec2(x + 5., 0.), 0., 1.); }`", extra: "gl.uniformMatrix4fv(gl.getUniformLocation(p, 'm'), false, [1,0,0,0, 0,1,0,0, 0,0,1,0, 2,0,0,1]);" }));
    expect(away.report).toMatch(/- drawArrays of 3: of 3 points 0 inside the view, 3 off to the right; w is 1 for every point\./);
    expect(away.report).toContain("m, as rows: [1, 0, 0, 2] [0, 1, 0, 0] [0, 0, 1, 0] [0, 0, 0, 1]");
    expect(away.report).toContain("none of their points is in the view");
    const behind = await check(GAME({ vs: "`#version 300 es\\nin vec2 a; uniform float x; void main(){ gl_Position = vec4(a + x, 0., -1.); }`" }));
    expect(behind.report).toContain("3 with gl_Position.w <= 0 (behind the camera); w is -1 for every point");
    // In view, and the colour of the background: that is another matter.
    const same = await check(GAME({ extra: "gl.clear(gl.COLOR_BUFFER_BIT);" }));
    expect(same.report).toMatch(/of 3 points [23] inside the view/);
    expect(same.report.match(/drawArrays of 3/g)).toHaveLength(1); // one frame
    expect(same.report).toContain("what hides them comes after the vertex shader");
    // Old shaders too; and one that shows something has nothing to explain.
    const old = GAME({ vs: "`attribute vec2 a; uniform float x; void main(){ gl_Position = vec4(a + vec2(x, 9.), 0., 1.); }`" });
    old["js/main.js"] = old["js/main.js"].replace('"webgl2"', '"webgl"').replace("#version 300 es\\nprecision highp float; out vec4 o; void main(){ o = vec4(.2,.7,.2,1.); }", "precision highp float; void main(){ gl_FragColor = vec4(.2,.7,.2,1.); }");
    expect((await check(old)).report).toMatch(/of 3 points 0 inside the view, (1 off to the right, )?[23] above the view/);
    expect((await check(GAME())).report).not.toContain("points");
  });

  it("names a canvas nothing draws on, and buttons that do nothing", async () => {
    const dead = await check({ "index.html": '<canvas></canvas><button>Go</button><button id="save">Save</button><button id="ok">OK</button><script>save.addEventListener("click", () => { /* later */ }); ok.onclick = () => { document.title = "x"; };</script>' });
    expect(dead.verdict).toBe("no");
    expect(dead.report).toContain("no script ever asked for its drawing context");
    expect(dead.report).toContain("no script listens to them: Go");
    expect(dead.report).toContain("their handlers are empty: Save");
    expect(dead.faults.map((f) => f.text).join()).not.toMatch(/OK/);
    // Listened to further out, sent with a form, switched off, or with a purpose of its own: nothing to say.
    const fine = await check({ "index.html": '<div id="bar"><button>A</button></div><form action="/x"><button>Send</button></form><button disabled>Off</button><button popovertarget="p">Menu</button><div id="p" popover>x</div><canvas id="c"></canvas><script>bar.addEventListener("click", (e) => { document.title = e.target.textContent; }); c.getContext("2d");</script>' });
    expect(fine.verdict, fine.report).toBe("yes");
    const all = await check({ "index.html": "<button>A</button><script>document.addEventListener('click', (e) => console.log(e.target));</script>" });
    expect(all.verdict, all.report).toBe("yes");
    expect(Buffer.from(all.screen!, "base64").subarray(0, 2).toString("hex")).toBe("ffd8"); // and a picture of it
  });

  it("says why, when reading the files shows it", async () => {
    const c = await check({ "index.html": '<canvas id="c"></canvas><script type="module" src="main.js"></script>', "main.js": "export function startApp() {}" });
    const lines = c.report.split("\n");
    const at = lines.findIndex((l) => l.includes("from reading the files"));
    expect(lines[at - 1]).toMatch(/^- Picture/);
    expect(lines[at + 1]).toContain("main.js only defines startApp");
    expect(lines[at + 2]).toMatch(/^At the start/);
  });

  it("knows the workspace by its real path too, and doesn't run an unchanged page again", async () => {
    const dir = await project({ "index.html": "<script></script>", "server.mjs": 'import http from "node:http";\nhttp.createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end("<p>served</p>"); }).listen(4568);' });
    const job = { page: "index.html", command: `cd ${dir} && node server.mjs` };
    const runs = new PageRuns();
    await new Promise((r) => setTimeout(r, 60));
    const one = await runs.run(setup!, dir, job);
    expect(one.report).toContain("served");
    const starts = Date.now();
    expect((await runs.run(setup!, dir, job, undefined, true)).report).toBe(one.report);
    expect(Date.now() - starts).toBeLessThan(500); // not run again
    await fs.writeFile(path.join(dir, "new.js"), "1");
    await new Promise((r) => setTimeout(r, 60));
    await runs.run(setup!, dir, job, undefined, true);
    expect(Date.now() - starts).toBeGreaterThan(1500);
    const again = Date.now();
    await fs.rm(path.join(dir, "new.js"));
    await runs.run(setup!, dir, job, undefined, true);
    expect(Date.now() - again).toBeGreaterThan(1500);
    // One that is stopped ends at once and leaves nothing to compare with.
    expect((await runs.run(setup!, dir, job, AbortSignal.abort())).verdict).toBe("unknown");
  });

  it("is a tool that asks nobody, and only runs what is in the workspace", async () => {
    const tool = makeRunPageTool(setup!);
    expect(tool.readOnly).toBe(true);
    const dir = await project({ "index.html": "<title>t</title><p>hello</p><script>1</script>" });
    const asked: unknown[] = [];
    const ctx = { cwd: dir, readFiles: new Map(), allowedRoots: [], ask: async (r: unknown) => (asked.push(r), true) } as unknown as ToolContext;
    expect((await tool.run({}, ctx)).content).toContain('Text: "hello"');
    expect(await tool.run({ page: "../x.html" }, ctx)).toMatchObject({ isError: true, content: expect.stringContaining("outside the workspace") });
    expect((await tool.run({ page: "nope.html" }, ctx)).isError).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe("the verdict", () => {
  const moment = { frames: 60, draws: 600, gl: 1, canvases: 1, text: "", picture: { size: "8x8", colours: 9, oneColour: 40, rows: ["blue", "green", "green"] } };
  const raw = (over: object) => ({ faults: [], notes: [], steps: [], loaded: true, start: moment, end: moment, ...over });
  it("is never a quiet pass", () => {
    expect(judge(raw({}), {}).verdict).toBe("yes");
    expect(judge(raw({ end: { ...moment, draws: 0 } }), {}).report).toContain("drew nothing: 0 draw calls in 60 frames");
    expect(judge(raw({ end: { ...moment, frames: 0 } }), {}).verdict).toBe("no");
    expect(judge(raw({ loaded: false, start: undefined, end: undefined, broken: "the browser didn't start" }), {})).toMatchObject({ verdict: "unknown", report: expect.stringContaining("Couldn't tell") });
    expect(judge(raw({ faults: [{ kind: "error", text: "x" }], broken: "later" }), {}).verdict).toBe("no");
  });
  it("sums up steps that came to nothing in one line", () => {
    const none = { frames: 0, draws: 0, change: 0 };
    const r = judge(raw({ steps: [{ step: { do: "click" }, ...none }, { step: { do: "key", key: "w" }, ...none }], faults: [{ kind: "error", text: "x" }] }), {}).report;
    expect(r).toContain("Then: click, key. Nothing changed.");
  });
});

describe("what changed since the last run", () => {
  const m = (draws: number, rows = ["blue", "blue", "blue"], colours = 1) => ({ frames: 100, draws, gl: 1, canvases: 1, text: "", picture: { size: "", colours, oneColour: 100, rows } });
  it("pictures are compared dot by dot: little may be chance, much is said", () => {
    const pic = (dots: string) => ({ ...m(300), picture: { ...m(300).picture, dots } });
    const p = (dots: string): PageCheck => ({ verdict: "yes", report: "", faults: [], start: pic(dots) });
    const half = "2a2".repeat(50) + "88f".repeat(50);
    expect(whatChanged(p("88f".repeat(100)), p(half), [])).toContain("50% of the picture looks different");
    expect(whatChanged(p("88f".repeat(100)), p("88f".repeat(98) + "2a2".repeat(2)), [])).toContain("about the same (2% of it differs");
    expect(whatChanged(p(half), p(half), [])).toContain("and the same picture");
    expect(pictureChange(p("88f".repeat(100)), p("89f".repeat(100)))).toBe(0); // a shade
    expect(pictureChange({ ...p(half), end: pic("000".repeat(100)) }, { ...p(half), end: pic("fff".repeat(100)) })).toBe(100); // after the steps
  });
  const c = (start: ReturnType<typeof m>, ...faults: string[]): PageCheck => ({ verdict: "no", report: "", start, faults: faults.map((text) => ({ kind: "error", text })) });
  it("names gone and new problems, and drawing that stopped; small differences are none", () => {
    expect(whatChanged(c(m(333), "A"), c(m(0), "B"), ["r.js"])).toBe("Since the last run (changed since: r.js): draw calls at the start 333, now 0; gone: A; new: B. It drew before: one of these changes stopped it.");
    expect(whatChanged(c(m(333)), c(m(340)), [])).toBe("Since the last run (no file changed since): the same faults.");
    expect(whatChanged(c(m(300)), c(m(300, ["light blue", "green", "green"], 40)), ["a.js"])).toContain("picture was 1 colours (blue, blue, blue), now 40 (light blue, green, green)");
  });
});

describe("what is run, and with what", () => {
  it("is the page written last, else the project's own, with its server", async () => {
    const dir = await project({ "index.html": "<script src=a.js></script>", "server.js": "", "game.html": "<script>1</script>", "doc.html": "<p>text</p>" });
    expect(defaultTarget(dir)).toEqual({ page: "index.html", command: "node server.js" });
    expect(defaultTarget(dir, ["game.html"])).toEqual({ page: "game.html" });
    expect(defaultTarget(dir, ["game.html", "doc.html"])).toBeUndefined(); // a document: nothing to run
    expect(defaultTarget(await project({ "a.txt": "" }))).toBeUndefined();
    expect(defaultTarget(await project({ "index.html": '<script type="module" src="/src/main.tsx"></script>' }))).toBeUndefined(); // has to be built
  });
  it("says what is missing", () => {
    expect(browserSetup({ enabled: false })).toEqual({ missing: "it is switched off in the settings" });
    expect(findBrowser("/nonexistent/chrome")).toBeUndefined();
    const args = jailArgs({ program: process.execPath, bwrap: "/usr/bin/bwrap", playwright: "/p" } as BrowserSetup, "/work").join(" ");
    for (const wall of ["--unshare-all", "--clearenv", "--cap-drop ALL", "--die-with-parent", "--new-session", "--ro-bind /work /ws"]) expect(args).toContain(wall);
    expect(args).not.toMatch(/--(dev-)?bind(-try)? /);
    expect(args).not.toContain("--share-net");
    const at = (ws: string) => jailArgs({ program: process.execPath, bwrap: "", playwright: "/p" }, ws).join(" ");
    expect(at("/home/me/game")).toContain("--ro-bind /home/me/game /home/me/game");
    for (const ws of ["/", "/tmp", "/usr"]) expect(at(ws)).not.toContain(`--ro-bind ${ws} ${ws} --ro-bind ${ws} /ws`);
  });
});

describe("before a turn may end", () => {
  async function run(results: (Partial<PageCheck> | undefined)[], rounds: StreamEvent[][], tools = coreTools) {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "athena-page-turn-"));
    const provider: Provider = {
      id: "s",
      async *chat() {
        yield* rounds.shift() ?? ([{ type: "text", text: "Done." }, { type: "done", stopReason: "end" }] as StreamEvent[]);
      },
      listModels: async () => [],
    };
    let ran = 0;
    const agent = new Agent({
      provider, model: "m", tools, cwd, systemPrompt: "s", ask: async () => true, mode: "full-auto", profile: { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "" },
      runPage: async () => (ran++, results.shift() as PageCheck | undefined),
    });
    const events: AgentEvent[] = [];
    for await (const ev of agent.run("go")) events.push(ev);
    return { ran, end: events.at(-1), nudges: agent.messages.filter((m) => m.role === "user").slice(1).map((m) => m.content) };
  }
  const write = (id: string, p = "a.js"): StreamEvent[] => [{ type: "tool_call", call: { id, name: "write", args: { path: p, content: `export const a = "${id}";\n` } } }, { type: "done", stopReason: "tool_calls" }];
  const say = (t: string): StreamEvent[] => [{ type: "text", text: t }, { type: "done", stopReason: "end" }];
  const no = (text: string): Partial<PageCheck> => ({ verdict: "no", faults: [{ kind: "error", text }], report: `It doesn't work: ${text}` });

  it("the page is run, and what is wrong is said as long as it is something new", async () => {
    const r = await run([no("first"), no("second"), no("second")], [write("1"), say("Done."), write("2", "b.js"), say("Fixed."), write("3", "c.js"), say("Really."), say("It can't be.")]);
    expect(r.ran).toBe(3);
    expect(r.nudges.filter((n) => n.includes("it was run, and it doesn't work yet"))).toEqual([expect.stringContaining("It doesn't work: first"), expect.stringContaining("It doesn't work: second")]);
    expect(r.end).toMatchObject({ type: "turn_end", reason: "done" });
  });

  it("a page that runs counts as having run; one that can't be told doesn't; and no code means no run", async () => {
    expect((await run([{ verdict: "yes", faults: [], report: "" }], [write("1"), say("Done.")])).nudges).toEqual([]);
    expect((await run([{ verdict: "unknown", faults: [], report: "" }], [write("1"), say("Done."), say("ok")])).nudges).toEqual([expect.stringContaining("nothing has run successfully since")]);
    expect((await run([], [write("1", "notes.md"), say("Done.")])).ran).toBe(0);
  });

  it("isn't run again when the model has run it itself since its last change", async () => {
    const tool = { name: "run_page", description: "", readOnly: true, parameters: { type: "object" as const, properties: {} }, run: async () => ({ content: "fine" }) };
    const call: StreamEvent[] = [{ type: "tool_call", call: { id: "p", name: "run_page", args: {} } }, { type: "done", stopReason: "tool_calls" }];
    expect((await run([], [write("1"), call, say("Done.")], [...coreTools, tool])).ran).toBe(0);
    expect((await run([{ verdict: "yes", faults: [], report: "" }], [write("1"), call.map((e) => structuredClone(e)), write("2"), say("Done.")], [...coreTools, tool])).ran).toBe(1);
  });
});

describe("the page is run when a turn starts and after changes", () => {
  const page = { name: "run_page", description: "", readOnly: true, parameters: { type: "object" as const, properties: {} }, run: async () => ({ content: "fine" }) };
  const no = (text: string) => ({ verdict: "no", faults: [{ kind: "error", text }], report: `It doesn't work: ${text}` }) as PageCheck;
  const yes = { verdict: "yes", faults: [], report: "It ran without errors" } as PageCheck;
  const use = (name: string, args: object, id = name): StreamEvent[] => [{ type: "tool_call", call: { id, name, args: args as Record<string, unknown> } }, { type: "done", stopReason: "tool_calls" }];
  const say = (t: string): StreamEvent[] => [{ type: "text", text: t }, { type: "done", stopReason: "end" }];
  const write = (id: string, content = `export const a = "${id}";\n`) => use("write", { path: `${id}.js`, content }, id);
  const wait = (id: string) => use("bash", { command: "sleep 0.2" }, id);

  async function run(opts: { results: (PageCheck | "hang")[]; rounds: StreamEvent[][]; target?: boolean; tools?: typeof coreTools; sees?: boolean }) {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "athena-page-first-"));
    const sent: string[] = [];
    const provider: Provider = {
      id: "s",
      async *chat(req) {
        sent.push(JSON.stringify(req.messages));
        yield* opts.rounds.shift() ?? say("Done.");
      },
      listModels: async () => [],
    };
    let ran = 0;
    let stopped = 0;
    const agent = new Agent({
      provider, model: "m", tools: opts.tools ?? [...coreTools, page], cwd, systemPrompt: "s", ask: async () => true, mode: "full-auto", profile: { tier: "standard", textTools: false, thresholds: THRESHOLDS.standard, why: "" },
      seesResults: () => !!opts.sees,
      pageTarget: () => (opts.target === false ? undefined : { page: "index.html" }),
      runPage: (_w, signal) => {
        ran++;
        signal?.addEventListener("abort", () => stopped++);
        const r = opts.results.shift();
        return r === "hang" ? new Promise(() => undefined) : new Promise((res) => setTimeout(() => res(r), 60));
      },
    });
    const events: AgentEvent[] = [];
    for await (const ev of agent.run("It's all blue.")) events.push(ev);
    const results = agent.messages.filter((m) => m.role === "tool").map((m) => m.content);
    return { ran, stopped, sent, events, results, roles: agent.messages.map((m) => m.role), end: events.at(-1) };
  }

  it("the model begins with what the page did, as a run in the conversation and not in the person's words", async () => {
    const r = await run({ results: [no("blue")], rounds: [say("I see.")] });
    expect(r.sent[0]).toContain("It doesn't work: blue");
    expect(r.roles.slice(-4)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(r.results[0]).toMatch(/^Run by itself as this turn starts/);
    expect(r.events.filter((e) => e.type === "tool_start" || e.type === "tool_end").length).toBe(2);
    expect(r.ran).toBe(1);
  });

  it("not where there is no page, or the model has no such tool; nothing is said when it can't be told", async () => {
    expect((await run({ results: [], rounds: [say("Hi.")], target: false })).ran).toBe(0);
    expect((await run({ results: [], rounds: [say("Hi.")], tools: coreTools })).ran).toBe(0);
    const r = await run({ results: [{ verdict: "unknown", faults: [], report: "?" }], rounds: [say("Hi.")] });
    expect(r.results).toEqual([]);
  });

  it("after a change the next result says how the page runs now; the same again in one line; and the end needs no other run when it works", async () => {
    const r = await run({ results: [no("one"), no("two"), no("two"), yes], rounds: [write("a"), wait("w1"), write("b"), wait("w2"), write("c"), wait("w3"), say("Done.")] });
    expect(r.results[2]).toMatch(/^\[The page was run with the files as they are now\. It doesn't work: two\]/);
    expect(r.results[4]).toContain("the same faults as before");
    expect(r.results[6]).toContain("It ran without errors");
    expect(r.results[1]).not.toContain("The page was run");
    expect(r.ran).toBe(4);
    expect(r.end).toMatchObject({ reason: "done" });
  });

  it("a thought that goes in circles gets how the page really runs, and the same fault with other numbers is the same", async () => {
    const loop: StreamEvent[] = [{ type: "thinking", text: "The terrain is below the camera. Let me check the depth test again before I change anything. ".repeat(60) }, { type: "done", stopReason: "end" }];
    const r = await run({ results: [no("draws 10"), no("draws 12")], rounds: [write("a"), loop, say("It can't be.")] });
    expect(r.sent[2]).toContain("How the page runs with the files as they are now: It doesn't work: draws 12");
    expect(r.sent[2]!.split("Let me check the depth test").length).toBe(2);
    expect(faultKey(no("draws 10"))).toBe(faultKey(no("draws 12")));
    expect(faultKey(no("draws"))).not.toBe(faultKey(no("drew")));
  });

  it("the same faults with another picture is news", async () => {
    const r = await run({ results: [no("one"), { ...no("one"), report: "It looks another way", differs: 40 }], rounds: [write("a"), wait("w"), say("Done."), say("Done.")] });
    expect(r.results[2]).toContain("It looks another way");
  });

  describe("a model that sees", () => {
    const pic = (c: PageCheck, screen: string) => ({ ...c, screen: Buffer.from(screen).toString("base64") });
    const shots = (r: { sent: string[] }, n: number) => (r.sent[n]!.match(/"mediaType":"image\/jpeg"/g) ?? []).length;
    it("is shown the page at the start and after a change, the same picture once", async () => {
      const r = await run({ sees: true, results: [pic(yes, "one"), pic(no("x"), "two"), pic(no("x"), "two"), pic(no("x"), "two")], rounds: [write("a"), wait("w"), use("run_page", {}), say("Done."), say("Really.")] });
      expect(shots(r, 0)).toBe(1);
      expect(shots(r, 1)).toBe(1);
      expect(shots(r, 2)).toBe(2);
      expect(shots(r, 3)).toBe(2);
      expect(r.results[2]).toContain("is what the page looks like now");
    });
    it("isn't shown the same picture twice, also when something else is wrong", async () => {
      const r = await run({ sees: true, results: [pic(no("x"), "one"), pic(no("y"), "one"), pic(no("y"), "one")], rounds: [write("a"), wait("w"), say("It can't be."), say("Really.")] });
      expect(r.results[2]).toContain("It doesn't work: y");
      expect(shots(r, 2)).toBe(1);
    });
    it("looks at what it made before it finishes, once; one that doesn't see isn't asked to", async () => {
      const go = (sees: boolean) => run({ sees, results: [pic(yes, "one"), pic(yes, "two"), pic(yes, "two")], rounds: [write("a"), say("Done."), say("It looks right.")] });
      const r = await go(true);
      expect(r.sent).toHaveLength(3);
      expect(r.sent[2]).toContain("Compare it with what the person asked for");
      expect(shots(r, 2)).toBe(2);
      expect(r.end).toMatchObject({ reason: "done" });
      const blind = await go(false);
      expect(blind.sent).toHaveLength(2);
      expect(blind.sent.join()).not.toContain("image/jpeg");
    });
  });

  it("a run overtaken by another change is dropped, and none is made while the files don't fit together", async () => {
    const r = await run({ results: [no("x"), "hang", yes], rounds: [write("a"), write("b"), wait("w"), say("Done.")] });
    expect(r.results.join()).toContain("It ran without errors");
    expect(r.stopped).toBe(1);
    const bad = await run({ results: [no("x"), no("later"), yes], rounds: [write("a", 'import { nope } from "./b.js";\nnope();\n'), write("b", "export const other = 1;\n"), wait("w"), say("I'll leave it."), say("Really.")] });
    expect(bad.results.slice(1).join()).not.toContain("The page was run");
  });

  it("once it works, the changes that made no difference before are put up for decision, once; only those still there", async () => {
    const edit = (id: string, from: string, to: string) => use("edit", { path: "a.js", old_text: from, new_text: to }, id);
    const file = "export const x = 1;\nexport const y = 2;\nexport const z = 3;\nexport const w = 4;\n";
    const r = await run({
      results: [no("blue 10"), no("blue 11"), no("blue 12"), no("blue 13"), no("crash"), no("blue 14"), yes, yes],
      rounds: [write("a", file), wait("w0"), edit("e1", "x = 1", "x = 11"), wait("w1"), edit("e2", "y = 2", "y = 22"), wait("w2"), edit("e3", "z = 3", "z = 33"), wait("w3"), edit("e4", "y = 22", "y = 2"), wait("w4"), edit("e5", "w = 4", "w = 44"), wait("w5"), say("Done.")],
    });
    const told = r.results.filter((x) => x.includes("so they were not what fixed it"));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain('- a.js: "x = 1" became "x = 11"');
    expect(told[0]).not.toContain("y = 2"); // taken back
    expect(told[0]).not.toContain("z = 3"); // it changed what was wrong
    expect(told[0]).not.toContain("w = 4"); // the one that fixed it
    expect((await run({ results: [yes, yes], rounds: [write("a", file), wait("w"), say("Done.")] })).results.join()).not.toContain("not what fixed it");
  });

  it("the turn's end waits for the run that is going, and nothing is left running", async () => {
    const r = await run({ results: [no("x"), yes], rounds: [write("a"), say("Done.")] });
    expect(r.ran).toBe(2);
    expect(r.end).toMatchObject({ reason: "done" });
  });
});

real("a page served on another computer (through athena-connect)", () => {
  it("opens through the connector's connections, is clicked and read, and nothing else reaches the jail", async () => {
    const net = await import("node:net");
    const { makeRemoteRunPageTool } = await import("../src/browser/tool.ts");
    // The other computer's dev server.
    const page = `<!doctype html><title>rail</title><button id="go">Start trains</button><p id="n">0</p>
      <script type="module" src="/app.js"></script>`;
    const app = `document.getElementById("go").onclick = () => { document.getElementById("n").textContent = "3 trains"; };`;
    const server = createServer((q, s) => (q.url === "/app.js" ? s.writeHead(200, { "content-type": "text/javascript" }).end(app) : s.writeHead(200, { "content-type": "text/html" }).end(page)));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    // The connector's side of tcp_open/write/read/close, as it carries them (only this port is the folder's).
    const streams = new Map<string, { sock: import("node:net").Socket; buf: Buffer[]; closed: boolean }>();
    let n = 0;
    const host = {
      connected: true,
      info: { machine: "PC", os: "windows", shell: "powershell", folder: "C:\\\\rail", commands: true },
      async request<T>(op: string, args: Record<string, unknown>): Promise<T> {
        if (op === "tcp_open") {
          if (args.port !== port) throw new Error(`Nothing this folder's commands run is listening on port ${args.port}`);
          const id = `tcp${++n}`;
          const sock = net.connect(port, "127.0.0.1");
          const st = { sock, buf: [] as Buffer[], closed: false };
          sock.on("data", (d: Buffer) => st.buf.push(d)).on("close", () => (st.closed = true)).on("error", () => (st.closed = true));
          await new Promise((r) => sock.once("connect", r));
          streams.set(id, st);
          return { stream: id } as T;
        }
        const st = streams.get(String(args.stream))!;
        if (op === "tcp_write") return void st.sock.write(Buffer.from(String(args.data), "base64")) as T;
        if (op === "tcp_read") {
          for (let i = 0; i < 50 && !st.buf.length && !st.closed; i++) await new Promise((r) => setTimeout(r, 20));
          const data = Buffer.concat(st.buf.splice(0)).toString("base64");
          return { data, closed: !data && st.closed } as T;
        }
        if (op === "tcp_close") return void st.sock.destroy() as T;
        throw new Error(op);
      },
    };
    const tool = makeRemoteRunPageTool(setup!, host as never);
    const ctx = { cwd: "/nowhere", ask: async () => true } as unknown as ToolContext;
    const refused = await tool.run({ port: port + 1 }, ctx);
    expect(refused.isError).toBe(true);
    expect(refused.content).toContain("Nothing this folder's commands run is listening");
    const r = await tool.run({ port, steps: [{ do: "click", target: "Start trains" }, { do: "read", expression: "document.getElementById('n').textContent" }] }, ctx);
    server.close();
    expect(r.content).toContain("3 trains");
    expect((r as { pageCheck?: PageCheck }).pageCheck?.screen).toBeTruthy();
  }, 120_000);
});
