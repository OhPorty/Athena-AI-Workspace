// Where pages a model wrote are run: a jail of its own for every check, with
// the workspace to look at (not to change), the browser, and nothing else. No
// network, no home folder, no other files, none of Athena's environment. What
// is in there can't reach anything, so nobody needs to be asked.
//
// The browser is real Chromium, because pages and games need its graphics
// (WebGL); the small browsers made for agents don't have them. Playwright's
// library drives it, inside the jail as well.

import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

export interface BrowserSetup {
  /** The browser's program. */
  program: string;
  bwrap: string;
  playwright: string;
}

const executable = (p: string) => {
  try {
    accessSync(p, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};
const onPath = (name: string) => (process.env.PATH ?? "").split(path.delimiter).map((d) => path.join(d, name)).find(executable);

/** The newest browser Playwright has installed, else a Chrome or Chromium of the system's. */
export function findBrowser(configured?: string): string | undefined {
  if (configured) return executable(configured) ? configured : undefined;
  const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? path.join(os.homedir(), ".cache", "ms-playwright");
  const builds = existsSync(cache) ? readdirSync(cache).flatMap((d) => (/^chromium(_headless_shell)?-\d+$/.test(d) ? [{ d, n: Number(d.split("-").pop()), shell: d.includes("shell") }] : [])) : [];
  for (const b of builds.sort((x, y) => y.n - x.n || Number(y.shell) - Number(x.shell))) {
    for (const sub of readdirSync(path.join(cache, b.d))) {
      for (const name of ["chrome-headless-shell", "headless_shell", "chrome"]) {
        const p = path.join(cache, b.d, sub, name);
        if (executable(p)) return p;
      }
    }
  }
  // (Not a snap: those start through a wrapper that needs the whole system.)
  return ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"].map(onPath).find((p) => p && !realpathSync(p).startsWith("/snap") && !realpathSync(p).endsWith("/snap"));
}

/** What a check needs, or why this computer can't do one. */
export function browserSetup(config: { path?: string; enabled?: boolean } = {}): BrowserSetup | { missing: string } {
  if (config.enabled === false) return { missing: "it is switched off in the settings" };
  if (process.platform !== "linux") return { missing: "pages are only run on Linux, where they can be locked in" };
  const bwrap = onPath("bwrap");
  if (!bwrap) return { missing: "bubblewrap (bwrap) is not installed" };
  const program = findBrowser(config.path);
  if (!program) return { missing: "there is no Chromium (npx playwright-core install chromium-headless-shell gets one)" };
  let playwright: string;
  try {
    playwright = path.dirname(require.resolve("playwright-core/package.json"));
  } catch {
    return { missing: "playwright-core is not installed" };
  }
  return { program, bwrap, playwright };
}

/** The jail's walls. Everything in it is listed here. */
export function jailArgs(setup: BrowserSetup, workspace: string, tunnel?: string): string[] {
  const program = realpathSync(setup.program);
  const runner = fileURLToPath(new URL("./runner.mjs", import.meta.url));
  return [
    "--unshare-all", "--die-with-parent", "--new-session", "--clearenv", "--cap-drop", "ALL",
    "--setenv", "HOME", "/tmp", "--setenv", "PATH", "/usr/bin:/bin", "--setenv", "LANG", "C.UTF-8",
    "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin", "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64",
    "--ro-bind-try", "/etc/fonts", "/etc/fonts", "--ro-bind-try", "/etc/ld.so.cache", "/etc/ld.so.cache", "--ro-bind-try", "/etc/alternatives", "/etc/alternatives",
    ...(program.startsWith("/opt/") ? ["--ro-bind", path.dirname(program), path.dirname(program)] : []),
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp",
    "--ro-bind", path.dirname(program), "/browser",
    "--ro-bind", setup.playwright, "/pw",
    "--ro-bind", realpathSync(process.execPath), "/node",
    "--ro-bind", runner, "/runner.mjs",
    // Also where it really is: commands name the workspace by its own path. (Not over the jail's own folders.)
    ...(path.resolve(workspace).split("/").length > 2 ? ["--ro-bind", workspace, path.resolve(workspace)] : []),
    "--ro-bind", workspace, "/ws", "--chdir", "/ws",
    // A page served on another computer (see remote/tunnel.ts): one socket, its only way out.
    ...(tunnel ? ["--bind", tunnel, "/tunnel.sock"] : []),
  ];
}

export interface Job {
  page?: string;
  command?: string;
  /** A page served on another computer: the socket here that reaches its server (see remote/tunnel.ts), and the path to open. */
  tunnel?: string;
  path?: string;
  steps?: Record<string, unknown>[];
  seconds?: number;
}

/** Run a job in the jail. The result is the runner's JSON; undefined when it gave none (with what it said instead). */
export function runInJail(setup: BrowserSetup, workspace: string, job: Job, signal?: AbortSignal): Promise<{ result?: unknown; said: string }> {
  const seconds = Math.min(90, job.seconds ?? 35);
  const full = { ...job, seconds, browser: `/browser/${path.basename(realpathSync(setup.program))}`, ...(job.tunnel ? { tunnel: "/tunnel.sock" } : {}) };
  return new Promise((resolve) => {
    const child = spawn(setup.bwrap, [...jailArgs(setup, workspace, job.tunnel), "/node", "/runner.mjs", JSON.stringify(full)], { stdio: ["ignore", "pipe", "pipe"], detached: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out.length < 2_000_000 ? (out += d.toString()) : undefined));
    child.stderr.on("data", (d: Buffer) => (err.length < 20_000 ? (err += d.toString()) : undefined));
    const kill = () => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        /* already gone */
      }
    };
    const timer = setTimeout(kill, (seconds + 10) * 1000);
    if (signal?.aborted) kill();
    signal?.addEventListener("abort", kill, { once: true });
    const end = (said: string) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      const json = out.match(/@@RESULT@@(.*)/)?.[1];
      try {
        resolve({ result: json ? JSON.parse(json) : undefined, said });
      } catch {
        resolve({ said });
      }
    };
    child.on("close", (code) => end((err || out).trim().slice(-600) || `it ended with code ${code}`));
    child.on("error", (e) => end(e.message));
  });
}
