import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { misfits } from "../src/tools/fit.ts";

async function project(files: Record<string, string>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-calls-"));
  for (const [f, t] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await fs.writeFile(path.join(dir, f), t);
  }
  return misfits(dir);
}

describe("a value a function can't do without", () => {
  const call = (fn: string, use: string) => project({ "a.js": `import { f } from "./b.js";\n${use}\n`, "b.js": fn });
  it("left out of a call is named, also when it is only handed on", async () => {
    expect(await call("export function f(a, list) { return list.map((x) => x + a); }", "f(1);")).toEqual(["a.js line 2 calls f with 1 value, but b.js has f(a, list) and uses list without checking whether it was given."]);
    expect((await call("function g(m) { for (const x of m) x(); }\nexport const f = (a, m) => { if (a) g(m); };", "f(1);"))[0]).toContain("uses m without checking");
    expect((await project({ "a.js": 'import * as b from "./b.js";\nb.f(1);\n', "b.js": "export function f(a, s) { return s.x + a; }" }))[0]).toContain("calls b.f with 1 value");
    expect((await project({ "a.js": 'import run from "./b.js";\nrun();\n', "b.js": "export default function go(s) { return s.x; }" }))[0]).toContain("calls run with 0 values");
  });
  it("isn't asked for when it may be left out, or the call can't be known", async () => {
    for (const fn of ["export function f(a, o = {}) { return o.x; }", "export function f(a, o) { return o ? o.x : a; }", "export function f(a, o) { if (!o) return a; return o.x; }", "export function f(a, o) { return o?.x; }", "export function f(a, o) { o = o || {}; return o.x; }", "export function f(a, o) { if (typeof o === 'object') return o.x; }", "export function f(a, o) { return a + o; }", "export function f(a, o) { return arguments.length > 1 ? o.x : a; }", "export function f(a, o) { return () => o.x; }", "export function f(a, o) { try { return o.x; } catch { return a; } }", "export function f(a, ...o) { return o.length; }"]) expect(await call(fn, "f(1);"), fn).toEqual([]);
    const fn = "export function f(a, o) { return o.x + a; }";
    expect(await call(fn, "f(1, {});")).toEqual([]);
    expect(await call(fn, "const v = [1, {}]; f(...v);")).toEqual([]);
    expect(await call(fn, "function k(f) { f(1); }\nk(Number);")).toEqual([]); // another f
  });
});

describe("a page nothing starts", () => {
  const page = '<canvas id="c"></canvas><script type="module" src="js/main.js"></script>';
  it("is said to be one", async () => {
    expect(await project({ "index.html": page, "js/main.js": 'import { s } from "./s.js";\nexport function startApp(c) { s(c); }\n', "js/s.js": "const M = new Map();\nexport const s = (c) => M.set(c, Math.max(1, 2));\n" })).toEqual(["Nothing happens when index.html is opened: js/main.js only defines startApp, and no script it loads calls anything."]);
  });
  it("not when anything is started, listened to, or can't be known", async () => {
    const def = "export function startApp() {}\n";
    for (const start of ["startApp();", "addEventListener('load', startApp);", "window.startApp = startApp;", "customElements.define('x-y', class extends HTMLElement {});", "class A { static { startApp(); } }", "await startApp();", "export const app = new App();\nclass App {}"]) expect(await project({ "index.html": page, "js/main.js": def + start }), start).toEqual([]);
    expect(await project({ "index.html": page.replace("<canvas", '<body onload="go()"><canvas'), "js/main.js": def })).toEqual([]);
    expect(await project({ "index.html": page, "js/main.js": `import "https://cdn.example.com/x.js";\n${def}` })).toEqual([]);
    expect(await project({ "index.html": page, "js/main.js": 'import "./go.js";\nexport function a() {}\n', "js/go.js": "document.title = 'x';" })).toEqual([]);
  });
});
