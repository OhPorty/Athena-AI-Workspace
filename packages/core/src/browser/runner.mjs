// Runs inside the jail (see jail.ts), never in Athena itself: opens a page in a hidden browser, does what it's told,
// and writes what happened as JSON. Plain JavaScript, because only Node, playwright-core and the browser are in there.
//
//   node runner.mjs '{"page":"index.html","command":"node server.js","steps":[...],"browser":"/browser/chrome"}'

import { spawn } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import http from "node:http";
import net from "node:net";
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

/** A server on another computer, reached through the one socket into the jail: served here on localhost. */
function serveTunnel(socket) {
  return new Promise((resolve) => {
    const server = net.createServer((browserSide) => {
      const far = net.connect(socket);
      browserSide.pipe(far).pipe(browserSide);
      const end = () => (browserSide.destroy(), far.destroy());
      browserSide.on("error", end).on("close", end);
      far.on("error", end).on("close", end);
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
  const t = (window.__athena = { frames: 0, draws: 0, vertices: 0, gl: 0, problems: [], locked: null, want: 0, shots: [], contexts: 0 });
  const problem = (kind, text) => {
    if (t.problems.length < 30 && !t.problems.some((p) => p.kind === kind && p.text === text)) t.problems.push({ kind, text: String(text).slice(0, 400) });
  };
  const buffers = new WeakMap();
  const vertexShaders = new WeakMap();
  let kept = 0;
  /* The biggest draw calls of a frame, with where their points land: the vertex shader is run again, apart, on the same numbers. */
  const GL2 = window.WebGL2RenderingContext?.prototype;
  const real2 = GL2 && Object.fromEntries(["drawArrays", "compileShader", "linkProgram", "bufferData", "attachShader"].map((n) => [n, GL2[n]]));
  const getContext2 = window.OffscreenCanvas?.prototype.getContext;
  const probe = (gl, name, a) => {
    const size = Number(a[name.startsWith("drawArrays") ? 2 : 1]) || 0;
    t.probedFrame ??= t.frames;
    if (t.frames !== t.probedFrame || (t.probe.length >= 3 && t.probe.every((p) => p.size >= size))) return;
    const program = gl.getParameter(gl.CURRENT_PROGRAM);
    const source = vertexShaders.get(program);
    if (!source || (gl.getUniformBlockIndex && gl.getProgramParameter(program, gl.ACTIVE_UNIFORM_BLOCKS))) return;
    const g = (t.lab ??= getContext2.call(new OffscreenCanvas(1, 1), "webgl2"));
    const f3 = /^\s*#version 300 es/.test(source);
    const made = g.createProgram();
    for (const [kind, text] of [[g.VERTEX_SHADER, source], [g.FRAGMENT_SHADER, f3 ? "#version 300 es\nprecision mediump float; out vec4 o; void main() { o = vec4(1.); }" : "precision mediump float; void main() { gl_FragColor = vec4(1.); }"]]) {
      const s = g.createShader(kind);
      g.shaderSource(s, text);
      real2.compileShader.call(g, s);
      real2.attachShader.call(g, made, s);
    }
    g.transformFeedbackVaryings(made, ["gl_Position"], g.INTERLEAVED_ATTRIBS);
    real2.linkProgram.call(g, made);
    if (!g.getProgramParameter(made, g.LINK_STATUS)) return;
    g.useProgram(made);
    const matrices = [];
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS); i++) {
      const u = gl.getActiveUniform(program, i);
      const base = u.name.replace(/\[0\]$/, "");
      for (let k = 0; k < u.size; k++) {
        const n = u.size > 1 ? `${base}[${k}]` : u.name;
        const at = g.getUniformLocation(made, n);
        const v = gl.getUniform(program, gl.getUniformLocation(program, n));
        if (u.type === gl.FLOAT_MAT4 && k === 0 && at) matrices.push({ name: base, v: Array.from(v) });
        if (!at) continue;
        const list = v?.length === undefined ? [Number(v)] : Array.from(v, Number);
        const set = { [gl.FLOAT_MAT4]: "uniformMatrix4fv", [gl.FLOAT_MAT3]: "uniformMatrix3fv", [gl.FLOAT_MAT2]: "uniformMatrix2fv", [gl.FLOAT]: "uniform1fv", [gl.FLOAT_VEC2]: "uniform2fv", [gl.FLOAT_VEC3]: "uniform3fv", [gl.FLOAT_VEC4]: "uniform4fv", [gl.INT]: "uniform1iv", [gl.BOOL]: "uniform1iv" }[u.type];
        if (!set) return; // a texture decides where points go, say
        if (set.includes("Matrix")) g[set](at, false, list);
        else g[set](at, list);
      }
    }
    let points = Infinity;
    const array = g.createVertexArray();
    g.bindVertexArray(array);
    const arrays = [];
    for (let i = 0; i < gl.getProgramParameter(program, gl.ACTIVE_ATTRIBUTES); i++) {
      const { name: n } = gl.getActiveAttrib(program, i);
      const from = gl.getAttribLocation(program, n);
      const to = g.getAttribLocation(made, n);
      if (from < 0 || to < 0) continue;
      const get = (x) => gl.getVertexAttrib(from, x);
      if (!get(gl.VERTEX_ATTRIB_ARRAY_ENABLED)) {
        g.vertexAttrib4fv(to, get(gl.CURRENT_VERTEX_ATTRIB));
        arrays.push(`${n} has no array`);
        continue;
      }
      const data = buffers.get(get(gl.VERTEX_ATTRIB_ARRAY_BUFFER_BINDING));
      if (!data) return;
      const [parts, type, stride] = [get(gl.VERTEX_ATTRIB_ARRAY_SIZE), get(gl.VERTEX_ATTRIB_ARRAY_TYPE), get(gl.VERTEX_ATTRIB_ARRAY_STRIDE)];
      const bytes = { [gl.FLOAT]: 4, [gl.UNSIGNED_BYTE]: 1, [gl.BYTE]: 1, [gl.UNSIGNED_SHORT]: 2, [gl.SHORT]: 2 }[type];
      if (!bytes) return;
      const offset = gl.getVertexAttribOffset(from, gl.VERTEX_ATTRIB_ARRAY_POINTER);
      const each = gl.getVertexAttrib && GL2 && gl instanceof WebGL2RenderingContext ? get(gl.VERTEX_ATTRIB_ARRAY_DIVISOR) : 0;
      const b = g.createBuffer();
      g.bindBuffer(g.ARRAY_BUFFER, b);
      real2.bufferData.call(g, g.ARRAY_BUFFER, data, g.STATIC_DRAW);
      g.enableVertexAttribArray(to);
      g.vertexAttribPointer(to, parts, type, get(gl.VERTEX_ATTRIB_ARRAY_NORMALIZED), stride, offset);
      if (each) g.vertexAttribDivisor(to, each);
      else points = Math.min(points, Math.floor((data.length - offset - parts * bytes) / (stride || parts * bytes)) + 1);
    }
    if (!Number.isFinite(points) || points < 1) return;
    const first = name.startsWith("drawArrays") ? Number(a[1]) || 0 : 0;
    const n = Math.min(20000, name.startsWith("drawArrays") ? Math.min(size, points - first) : points);
    const out = g.createBuffer();
    g.bindBuffer(g.TRANSFORM_FEEDBACK_BUFFER, out);
    real2.bufferData.call(g, g.TRANSFORM_FEEDBACK_BUFFER, n * 16, g.STREAM_READ);
    g.bindBufferBase(g.TRANSFORM_FEEDBACK_BUFFER, 0, out);
    g.enable(g.RASTERIZER_DISCARD);
    g.beginTransformFeedback(g.POINTS);
    real2.drawArrays.call(g, g.POINTS, first, n);
    g.endTransformFeedback();
    const pos = new Float32Array(n * 4);
    g.getBufferSubData(g.TRANSFORM_FEEDBACK_BUFFER, 0, pos);
    g.bindBufferBase(g.TRANSFORM_FEEDBACK_BUFFER, 0, null);
    g.deleteBuffer(out);
    if (g.getError()) return;
    const c = { inside: 0, behind: 0, left: 0, right: 0, below: 0, above: 0, near: 0, far: 0, nan: 0 };
    let [lo, hi] = [Infinity, -Infinity];
    for (let i = 0; i < n; i++) {
      const [x, y, z, w] = pos.subarray(i * 4, i * 4 + 4);
      if (![x, y, z, w].every(Number.isFinite)) {
        c.nan++;
        continue;
      }
      lo = Math.min(lo, w);
      hi = Math.max(hi, w);
      if (w <= 0) c.behind++;
      else if (x < -w) c.left++;
      else if (x > w) c.right++;
      else if (y < -w) c.below++;
      else if (y > w) c.above++;
      else if (z < -w) c.near++;
      else if (z > w) c.far++;
      else c.inside++;
    }
    const hides = [];
    if (gl.isEnabled(gl.CULL_FACE)) hides.push("CULL_FACE is on");
    if (gl.isEnabled(gl.SCISSOR_TEST)) hides.push("SCISSOR_TEST is on");
    if (!gl.getParameter(gl.COLOR_WRITEMASK).some(Boolean)) hides.push("colorMask is all false");
    if (gl.getParameter(gl.FRAMEBUFFER_BINDING)) hides.push("it draws into a framebuffer, not the canvas");
    const view = gl.getParameter(gl.VIEWPORT);
    if (view[2] !== gl.drawingBufferWidth || view[3] !== gl.drawingBufferHeight) hides.push(`the viewport is ${Array.from(view).join(",")}, the canvas ${gl.drawingBufferWidth}x${gl.drawingBufferHeight}`);
    t.probe.push({ size, what: `${name} of ${size}`, n, c, w: [lo, hi], matrices: matrices.slice(0, 4), hides, arrays });
    t.probe.sort((p, q) => q.size - p.size).splice(3);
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
        if (t.probe) {
          try {
            probe(this, name, a);
          } catch {
            /* what can't be worked out isn't reported */
          }
        }
        if (t.draws <= 400) {
          const e = this.getError();
          if (e) problem("webgl", `${name} gave ${{ 1280: "INVALID_ENUM", 1281: "INVALID_VALUE", 1282: "INVALID_OPERATION", 1285: "OUT_OF_MEMORY", 1286: "INVALID_FRAMEBUFFER_OPERATION" }[e] ?? `error ${e}`}`);
        }
        return r;
      };
    }
    // What the probe below needs to work out again where points land: what buffers hold, and which shaders a program has.
    const bound = (gl, target) => (target === 0x8892 ? gl.getParameter(0x8894) : null);
    const bufferData = p.bufferData;
    p.bufferData = function (target, data, usage, from = 0, length) {
      const r = bufferData.apply(this, arguments);
      const b = bound(this, target);
      if (b && kept < 96e6) {
        const step = data?.BYTES_PER_ELEMENT ?? 1;
        const copy = typeof data === "number" ? new Uint8Array(data) : data?.buffer ? new Uint8Array(data.buffer, data.byteOffset + from * step, length ? length * step : data.byteLength - from * step).slice() : data ? new Uint8Array(data).slice() : undefined;
        if (copy) {
          kept += copy.length - (buffers.get(b)?.length ?? 0);
          buffers.set(b, copy);
        }
      }
      return r;
    };
    const bufferSub = p.bufferSubData;
    p.bufferSubData = function (target, offset, data, from = 0, length) {
      const r = bufferSub.apply(this, arguments);
      const mine = buffers.get(bound(this, target));
      if (mine && data) {
        const step = data.BYTES_PER_ELEMENT ?? 1;
        const part = data.buffer ? new Uint8Array(data.buffer, data.byteOffset + from * step, length ? length * step : data.byteLength - from * step) : new Uint8Array(data);
        if (offset + part.length <= mine.length) mine.set(part, offset);
      }
      return r;
    };
    const attach = p.attachShader;
    p.attachShader = function (g, s) {
      if (s && this.getShaderParameter(s, 0x8b4f) === 0x8b31) vertexShaders.set(g, this.getShaderSource(s));
      return attach.call(this, g, s);
    };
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
    if (c) {
      this.__kind = kind;
      t.contexts++;
    }
    return c;
  };
  const off = HTMLCanvasElement.prototype.transferControlToOffscreen;
  if (off)
    HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
      t.contexts++;
      return off.call(this);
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
  // Small, and coarse on purpose: for comparing with another run.
  return { size: `${shot.w}x${shot.h}`, dots: Array.from({ length: n }, (_, i) => [0, 1, 2].map((k) => (data[i * 4 + k] >> 4).toString(16)).join("")).join(""), colours: counts.size, oneColour: Math.round(top * 100), rows: rows.map((r) => colour([r[0] / r[3], r[1] / r[3], r[2] / r[3]])) };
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
  const base = job.tunnel ? await serveTunnel(job.tunnel) : job.command ? ((await startCommand(job.command)) ?? (await serveFiles())) : await serveFiles();
  if (job.command && !job.tunnel && !out.server?.ok) note("The rest was checked with the files served as they are.");
  const page_ = job.page ?? "index.html";
  const url = job.tunnel ? `${base}${job.path?.startsWith("/") ? job.path : `/${job.path ?? ""}`}` : job.command && out.server?.ok && page_ === "index.html" ? `${base}/` : `${base}/${page_.split("/").map(encodeURIComponent).join("/")}`;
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
          frames: t.frames, draws: t.draws, vertices: t.vertices, gl: t.gl, problems: t.problems, locked: !!t.locked, shot, contexts: t.contexts,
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

  /* Buttons no script listens to (nor to anything around them), and ones whose handler holds nothing. */
  const deadButtons = async () => {
    const CLICK = /^(click|mousedown|mouseup|pointerdown|pointerup|touchstart|touchend|submit)$/;
    const at = async (expression) => {
      const { result } = await cdp.send("Runtime.evaluate", { expression, objectGroup: "buttons" });
      if (!result?.objectId || result.subtype === "null") return [];
      return (await cdp.send("DOMDebugger.getEventListeners", { objectId: result.objectId })).listeners.filter((l) => CLICK.test(l.type));
    };
    const list = `[...document.querySelectorAll("button, [role=button], input[type=button]")].filter((e) => { const r = e.getBoundingClientRect(); return r.width && r.height && !e.disabled && !e.matches("[popovertarget], [commandfor], [formaction]") && !(e.form && e.type === "submit") && !e.closest("summary, a[href]"); }).slice(0, 40)`;
    const labels = await page.evaluate((l) => (0, eval)(l).map((e) => (e.innerText || e.value || e.getAttribute("aria-label") || e.title || e.id || "?").trim().slice(0, 24)), list);
    if (!labels.length) return;
    const around = await Promise.all(["window", "document", "document.documentElement", "document.body"].map(at));
    if (around.some((l) => l.length)) return; // clicks are taken further out: which ones can't be told
    const dead = [];
    const empty = [];
    for (let i = 0; i < labels.length; i++) {
      const depth = await page.evaluate(([l, n]) => { let d = 0; for (let e = (0, eval)(l)[n]; e && e !== document.body; e = e.parentElement) d++; return Math.min(d, 12); }, [list, i]);
      const mine = await at(`(${list})[${i}]`);
      let outer = false;
      for (let d = 1; d < depth && !outer; d++) outer = (await at(`(${list})[${i}]${".parentElement".repeat(d)}`)).length > 0;
      if (outer) continue;
      if (!mine.length) dead.push(labels[i]);
      else {
        const texts = [];
        for (const l of mine) {
          const { result } = await cdp.send("Runtime.callFunctionOn", { functionDeclaration: "function () { return Function.prototype.toString.call(this); }", objectId: l.handler?.objectId, returnByValue: true }).catch(() => ({ result: {} }));
          texts.push(String(result?.value ?? "?"));
        }
        if (texts.every((x) => /(=>|\))\s*\{\s*\}\s*$/.test(x.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "")))) empty.push(labels[i]);
      }
    }
    if (dead.length) fault("control", `Clicking these does nothing, no script listens to them: ${dead.slice(0, 15).join(", ")}`);
    if (empty.length) fault("control", `Clicking these does nothing, their handlers are empty: ${empty.slice(0, 15).join(", ")}`);
  };

  if (out.loaded) {
    await sleep(1500);
    let last = await state();
    take(last);
    out.start = { frames: last.frames, draws: last.draws, vertices: last.vertices, gl: last.gl, canvases: last.canvases, contexts: last.contexts, picture: describe(last.shot), text: last.text, controls: last.controls };
    await limit(deadButtons(), 5000, "no answer").catch(() => {});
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
    out.end = { frames: last.frames, draws: last.draws, gl: last.gl, canvases: last.canvases, contexts: last.contexts, picture: describe(last.shot), text: last.text };
    out.screen = (await limit(page.screenshot({ type: "jpeg", quality: 75, timeout: 4000 }), 4500, "no answer").catch(() => undefined))?.toString("base64");
    // It draws and nothing is to be seen: where does it all go?
    if (last.gl && last.draws && out.end.picture?.oneColour >= 99) {
      await limit(page.evaluate(() => void (window.__athena.probe = [])), 3000, "stuck");
      await sleep(400);
      out.probe = await limit(
        page.evaluate(() => {
          const p = window.__athena.probe;
          window.__athena.probe = undefined;
          return p;
        }),
        3000,
        "stuck",
      );
    }
  }
} catch (e) {
  if (e.message === "stuck") fault("stuck", "The page stopped responding (a script is keeping it busy without a break).");
  else out.broken = e.message.split("\n").slice(0, 3).join(" ").slice(0, 400);
}
finish();
