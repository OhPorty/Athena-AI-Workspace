// Runs inside the jail (see jail.ts), never in Athena itself: opens a page in a hidden browser, does what it's told,
// and writes what happened as JSON. Plain JavaScript, because only Node, playwright-core and the browser are in there.
//
//   node runner.mjs '{"page":"index.html","command":"node server.js","steps":[...],"browser":"/browser/chrome"}'

import { spawn } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";

const job = JSON.parse(process.argv[2]);
const { chromium } = createRequire("/pw/")("/pw/index.js");
const WS = "/ws";
const out = { faults: [], notes: [], steps: [], server: undefined, url: undefined, canvases: [], text: "", loaded: false };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const limit = (p, ms, what) => Promise.race([p, sleep(ms).then(() => Promise.reject(new Error(what)))]);

let finished = false;
function finish() {
  if (finished) return;
  finished = true;
  process.stdout.write(`\n@@RESULT@@${JSON.stringify(out)}\n`, () => process.exit(0));
}
setTimeout(() => {
  fault("stopped", "The page was still busy after the time for this check was up.");
  finish();
}, (job.seconds ?? 35) * 1000).unref();

const seen = new Set();
function fault(kind, text, where) {
  const key = `${kind}|${text}|${where ?? ""}`;
  if (seen.has(key)) return;
  seen.add(key);
  if (out.faults.length < 20) out.faults.push({ kind, text: String(text).slice(0, 500), ...(where ? { where } : {}) });
}
/** What the page prints: the first lines, the last ones, and how often each place printed. */
const printed = new Map();
function said(text, where) {
  out.printed = (out.printed ?? 0) + 1;
  const place = where ?? "?";
  const p = printed.get(place) ?? { where, n: 0, first: text.slice(0, 240), last: undefined };
  p.n++;
  if (p.n > 1) p.last = text.slice(0, 240);
  printed.set(place, p);
  if (printed.size <= 14) out.console = [...printed.values()];
}
const notes = new Set();
function note(text) {
  if (notes.has(text) || notes.size > 10) return;
  notes.add(text);
  out.notes.push(text.slice(0, 300));
}

// ---- serving the page ----

const TYPES = {
  ".html": "text/html", ".htm": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".wasm": "application/wasm", ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav",
  ".glsl": "text/plain", ".vert": "text/plain", ".frag": "text/plain", ".txt": "text/plain", ".woff2": "font/woff2",
};

function serveFiles() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let rel = decodeURIComponent(new URL(req.url, "http://x").pathname);
      let file = path.join(WS, path.posix.normalize(rel));
      try {
        if (statSync(file).isDirectory()) file = path.join(file, "index.html");
        statSync(file);
      } catch {
        res.writeHead(404);
        return res.end();
      }
      res.writeHead(200, { "content-type": TYPES[path.extname(file).toLowerCase()] ?? "application/octet-stream" });
      createReadStream(file).on("error", () => res.destroy()).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

/** Ports something listens on. The jail has a network of its own, so these are only what was started in here. */
function listening() {
  const ports = new Set();
  for (const f of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    if (!existsSync(f)) continue;
    for (const line of readFileSync(f, "utf8").split("\n").slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c[3] === "0A") ports.add(parseInt(c[1].split(":").pop(), 16));
    }
  }
  return ports;
}

async function startCommand(command) {
  const before = listening();
  const child = spawn("bash", ["-c", command], { cwd: WS, stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  let code;
  child.stdout.on("data", (d) => (said += d));
  child.stderr.on("data", (d) => (said += d));
  child.on("close", (c) => (code = c));
  for (let i = 0; i < 40; i++) {
    await sleep(150);
    const port = [...listening()].find((p) => !before.has(p));
    if (port) {
      out.server = { ok: true, port, said: said.trim().slice(0, 400) };
      return `http://127.0.0.1:${port}`;
    }
    if (code !== undefined) break;
  }
  out.server = { ok: false, said: said.trim().slice(0, 600), code };
  fault("server", `"${command}" ${code !== undefined ? `ended (exit code ${code})` : "ran"} without serving anything${said.trim() ? `. It said: ${said.trim().slice(0, 300)}` : ""}`);
  return undefined;
}

// ---- what is watched inside the page ----

/* Runs in the page before any of its scripts. */
function instrument() {
  const t = (window.__athena = { frames: 0, draws: 0, vertices: 0, gl: 0, problems: [], locked: null, want: 0, shots: [] });
  const problem = (kind, text) => {
    if (t.problems.length < 30 && !t.problems.some((p) => p.kind === kind && p.text === text)) t.problems.push({ kind, text: String(text).slice(0, 400) });
  };
  for (const P of [window.WebGL2RenderingContext, window.WebGLRenderingContext]) {
    if (!P) continue;
    const p = P.prototype;
    for (const [name, at] of [["drawArrays", 2], ["drawElements", 1], ["drawArraysInstanced", 2], ["drawElementsInstanced", 1]]) {
      const real = p[name];
      if (!real) continue;
      p[name] = function (...a) {
        t.draws++;
        t.vertices += Number(a[at]) || 0;
        const r = real.apply(this, a);
        if (t.draws <= 400) {
          const e = this.getError();
          if (e) problem("webgl", `${name} gave ${{ 1280: "INVALID_ENUM", 1281: "INVALID_VALUE", 1282: "INVALID_OPERATION", 1285: "OUT_OF_MEMORY", 1286: "INVALID_FRAMEBUFFER_OPERATION" }[e] ?? `error ${e}`}`);
        }
        return r;
      };
    }
    const compile = p.compileShader;
    p.compileShader = function (s) {
      compile.call(this, s);
      if (!this.getShaderParameter(s, this.COMPILE_STATUS) && !this.isContextLost()) {
        const src = (this.getShaderSource(s) ?? "").trim();
        problem("shader", `${(this.getShaderInfoLog(s) ?? "").trim() || "didn't compile"} (the source given starts with: ${src.slice(0, 80).replace(/\s+/g, " ") || "nothing"})`);
      }
    };
    const link = p.linkProgram;
    p.linkProgram = function (g) {
      link.call(this, g);
      if (!this.getProgramParameter(g, this.LINK_STATUS) && !this.isContextLost()) problem("shader", `program didn't link: ${(this.getProgramInfoLog(g) ?? "").trim() || "no reason given"}`);
    };
  }
  const get = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (kind, ...a) {
    const c = get.call(this, kind, ...a);
    if (/webgl/.test(kind)) {
      if (c) t.gl++;
      else problem("webgl", `this canvas gave no ${kind} context${this.__kind && this.__kind !== kind ? ` (it already has a ${this.__kind} one)` : ""}`);
    }
    if (c) this.__kind = kind;
    return c;
  };
  // A small copy of the biggest canvas, taken right after a frame is drawn (later it may be blank).
  const look = () => {
    const all = [...document.querySelectorAll("canvas")].filter((c) => c.width && c.height);
    const c = all.sort((a, b) => b.width * b.height - a.width * a.height)[0];
    if (!c) return undefined;
    const W = 48;
    const H = 27;
    const s = new OffscreenCanvas(W, H);
    const x = s.getContext("2d", { willReadFrequently: true });
    try {
      x.drawImage(c, 0, 0, W, H);
      return { w: c.width, h: c.height, data: Array.from(x.getImageData(0, 0, W, H).data) };
    } catch {
      return undefined;
    }
  };
  const raf = window.requestAnimationFrame.bind(window);
  window.requestAnimationFrame = (f) =>
    raf((time) => {
      t.frames++;
      const d = t.draws;
      try {
        f(time);
      } finally {
        if (t.want && (t.draws > d || t.want > 1)) {
          const shot = look();
          if (shot) {
            t.shot = shot;
            t.want = 0;
          } else t.want++;
        }
      }
    });
  window.__athenaLook = look;
  // Pointer lock doesn't exist without a window: this stands in for it, and wants a click first, as the real one does.
  Object.defineProperty(Document.prototype, "pointerLockElement", { configurable: true, get: () => t.locked });
  const change = (name) => setTimeout(() => document.dispatchEvent(new Event(name)), 0);
  Element.prototype.requestPointerLock = function () {
    if (!navigator.userActivation?.hasBeenActive) {
      change("pointerlockerror");
      return Promise.reject(new DOMException("A user gesture is required to request Pointer Lock.", "NotAllowedError"));
    }
    t.locked = this;
    change("pointerlockchange");
    return Promise.resolve();
  };
  Document.prototype.exitPointerLock = function () {
    t.locked = null;
    change("pointerlockchange");
  };
}

// ---- reading what it shows ----

function colour([r, g, b]) {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max < 28) return "black";
  if (min > 225) return "white";
  if (max - min < 22) return max < 90 ? "dark grey" : max > 180 ? "light grey" : "grey";
  const h = max === r ? ((g - b) / (max - min) + 6) % 6 : max === g ? (b - r) / (max - min) + 2 : (r - g) / (max - min) + 4;
  const name = ["red", "orange", "yellow", "green", "green", "teal", "light blue", "blue", "purple", "pink", "pink", "red"][Math.round(h * 2) % 12];
  return (max < 100 ? "dark " : "") + name;
}

function describe(shot) {
  if (!shot) return undefined;
  const { data } = shot;
  const n = data.length / 4;
  const counts = new Map();
  const rows = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]];
  for (let i = 0; i < n; i++) {
    const [r, g, b] = [data[i * 4], data[i * 4 + 1], data[i * 4 + 2]];
    const key = `${r >> 4},${g >> 4},${b >> 4}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    const row = rows[Math.min(2, Math.floor((Math.floor(i / 48) / 27) * 3))];
    row[0] += r;
    row[1] += g;
    row[2] += b;
    row[3]++;
  }
  const top = Math.max(...counts.values()) / n;
  return { size: `${shot.w}x${shot.h}`, colours: counts.size, oneColour: Math.round(top * 100), rows: rows.map((r) => colour([r[0] / r[3], r[1] / r[3], r[2] / r[3]])) };
}

function changed(a, b) {
  if (!a || !b || a.data.length !== b.data.length) return undefined;
  const n = a.data.length / 4;
  let d = 0;
  for (let i = 0; i < n; i++) if (Math.abs(a.data[i * 4] - b.data[i * 4]) + Math.abs(a.data[i * 4 + 1] - b.data[i * 4 + 1]) + Math.abs(a.data[i * 4 + 2] - b.data[i * 4 + 2]) > 24) d++;
  return Math.round((d / n) * 100);
}

// ---- the check ----

try {
  const base = job.command ? ((await startCommand(job.command)) ?? (await serveFiles())) : await serveFiles();
  if (job.command && !out.server?.ok) note("The rest was checked with the files served as they are.");
  const page_ = job.page ?? "index.html";
  const url = job.command && out.server?.ok && page_ === "index.html" ? `${base}/` : `${base}/${page_.split("/").map(encodeURIComponent).join("/")}`;
  out.url = url.replace(base, "");
  const strip = (s) => String(s ?? "").split(base).join("").replace(/^\//, "");

  const browser = await chromium.launch({
    executablePath: job.browser,
    chromiumSandbox: false, // the jail is the boundary
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--disable-dev-shm-usage", "--mute-audio", "--autoplay-policy=no-user-gesture-required"],
  });
  const context = await browser.newContext({ viewport: { width: 800, height: 450 }, serviceWorkers: "block" });
  const page = await context.newPage();
  await page.addInitScript(instrument);
  page.on("dialog", (d) => {
    note(`It opened a dialog: ${d.message()}`);
    d.dismiss().catch(() => {});
  });
  page.on("console", (m) => {
    const l = m.location();
    if (m.type() !== "error") return said(m.text(), l?.url ? `${strip(l.url)}${l.lineNumber !== undefined ? `:${l.lineNumber + 1}` : ""}` : undefined);
    if (/Failed to load resource/.test(m.text())) return; // said better below
    fault("console", m.text(), l?.url ? `${strip(l.url)}${l.lineNumber ? `:${l.lineNumber + 1}` : ""}` : undefined);
  });
  const isLocal = (u) => u.startsWith(base) || u.startsWith("data:") || u.startsWith("blob:");
  page.on("requestfailed", (r) => (isLocal(r.url()) ? fault("request", `${strip(r.url())} couldn't be loaded (${r.failure()?.errorText ?? "failed"})`) : note(`It asks for ${r.url().slice(0, 120)}. There is no network in this check, so whether that works is unknown.`)));
  page.on("response", (r) => {
    if (r.status() >= 400 && !/favicon\.ico$/.test(r.url())) fault("request", `${strip(r.url())} answered ${r.status()}`);
  });
  // Exceptions with the place they come from (a page error event has none for syntax errors).
  const cdp = await context.newCDPSession(page);
  await cdp.send("Runtime.enable");
  cdp.on("Runtime.exceptionThrown", ({ exceptionDetails: e }) => {
    const text = (e.exception?.description ?? e.text ?? "error").split("\n")[0].replace(/^Uncaught (\(in promise\) )?/, "");
    const frame = e.stackTrace?.callFrames?.find((f) => isLocal(f.url)) ?? { url: e.url, lineNumber: e.lineNumber };
    fault("error", text, frame?.url ? `${strip(frame.url)}:${(frame.lineNumber ?? 0) + 1}` : undefined);
  });

  await limit(page.goto(url, { waitUntil: "load", timeout: 10000 }), 11000, "it didn't finish loading in 10 seconds").then(
    () => (out.loaded = true),
    (e) => fault("load", `The page didn't load: ${e.message.split("\n")[0]}`),
  );

  const state = async () => {
    await limit(page.evaluate(() => void (window.__athena.want = 1)), 4000, "stuck");
    await sleep(350);
    return limit(
      page.evaluate(() => {
        const t = window.__athena;
        const shot = t.shot ?? window.__athenaLook();
        t.shot = undefined;
        t.want = 0;
        const visible = (e) => {
          const r = e.getBoundingClientRect();
          const s = getComputedStyle(e);
          return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.05;
        };
        const controls = [...document.querySelectorAll("button, a[href], input, select, textarea, [role=button]")].filter(visible).slice(0, 25);
        return {
          frames: t.frames, draws: t.draws, vertices: t.vertices, gl: t.gl, problems: t.problems, locked: !!t.locked, shot,
          canvases: document.querySelectorAll("canvas").length,
          text: document.body ? document.body.innerText.replace(/\s+/g, " ").trim().slice(0, 600) : "",
          controls: controls.map((e) => `${e.tagName.toLowerCase()}${e.id ? `#${e.id}` : ""} "${(e.innerText || e.value || e.placeholder || e.getAttribute("aria-label") || "").trim().slice(0, 30)}"`),
        };
      }),
      4000,
      "stuck",
    );
  };
  const take = (s) => {
    for (const p of s.problems) fault(p.kind, p.text);
  };

  if (out.loaded) {
    await sleep(1500);
    let last = await state();
    take(last);
    out.start = { frames: last.frames, draws: last.draws, vertices: last.vertices, gl: last.gl, canvases: last.canvases, picture: describe(last.shot), text: last.text, controls: last.controls };
    const steps = job.steps ?? (last.canvases ? [{ do: "click" }, { do: "key", key: "w", seconds: 1.2 }, { do: "move", dx: 120, dy: 0 }, { do: "wait", seconds: 1 }] : []);
    for (const s of steps.slice(0, 20)) {
      const faultsBefore = out.faults.length;
      const did = { step: s };
      try {
        if (s.do === "click") {
          if (s.target) {
            const t = /^[#.[]/.test(s.target) ? page.locator(s.target).first() : page.getByRole("button", { name: s.target }).or(page.getByRole("link", { name: s.target })).or(page.getByText(s.target)).first();
            await t.click({ timeout: 2500 });
          } else await limit(page.mouse.click(s.x ?? 400, s.y ?? 225), 3000, "the click wasn't taken");
        } else if (s.do === "key") {
          const k = String(s.key ?? "").length === 1 ? String(s.key) : String(s.key ?? "Enter").replace(/^space$/i, "Space").replace(/^esc$/i, "Escape");
          await page.keyboard.down(k);
          await sleep(Math.min(5, Math.max(0.05, Number(s.seconds ?? 0.1))) * 1000);
          await page.keyboard.up(k);
        } else if (s.do === "type") {
          const t = /^[#.[]/.test(s.target ?? "") ? page.locator(s.target).first() : page.getByLabel(s.target ?? "").or(page.getByPlaceholder(s.target ?? "")).first();
          await t.fill(String(s.text ?? ""), { timeout: 2500 });
        } else if (s.do === "move") {
          await limit(
            page.evaluate(([dx, dy]) => {
              const to = document.pointerLockElement ?? document.elementFromPoint(400, 225) ?? document.body;
              for (let i = 0; i < 10; i++) to.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 400, clientY: 225, movementX: dx / 10, movementY: dy / 10 }));
            }, [Number(s.dx ?? 0), Number(s.dy ?? 0)]),
            3000,
            "the move wasn't taken",
          );
        } else if (s.do === "read") {
          did.value = await limit(page.evaluate((e) => {
            const v = (0, eval)(`(${e})`);
            const seen = new Set();
            return JSON.stringify(v, (k, x) => (typeof x === "object" && x !== null ? (seen.has(x) ? "…" : (seen.add(x), ArrayBuffer.isView(x) ? Array.from(x).slice(0, 20) : x)) : typeof x === "function" ? "function" : x))?.slice(0, 600) ?? String(v);
          }, String(s.expression ?? "document.title")), 3000, "no answer");
        } else if (s.do === "wait") await sleep(Math.min(8, Math.max(0, Number(s.seconds ?? 1))) * 1000);
        else did.failed = `there is no "${s.do}" step`;
      } catch (e) {
        did.failed = e.message.split("\n")[0].slice(0, 160);
      }
      await sleep(200);
      const now = await state();
      take(now);
      did.frames = now.frames - last.frames;
      did.draws = now.draws - last.draws;
      did.locked = now.locked;
      did.change = changed(last.shot, now.shot);
      if (now.text !== last.text) did.text = now.text.slice(0, 250);
      if (out.faults.length > faultsBefore) did.newFaults = out.faults.length - faultsBefore;
      out.steps.push(did);
      last = now;
    }
    out.end = { frames: last.frames, draws: last.draws, gl: last.gl, canvases: last.canvases, picture: describe(last.shot), text: last.text };
  }
} catch (e) {
  if (e.message === "stuck") fault("stuck", "The page stopped responding (a script is keeping it busy without a break).");
  else out.broken = e.message.split("\n").slice(0, 3).join(" ").slice(0, 400);
}
finish();
