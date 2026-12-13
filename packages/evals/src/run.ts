// Eval runner: runs each task against each model in a fresh copy of its
// fixture, then grades the result with checks the model never saw.
//
//   npm run evals -- [--model small|mid|<provider:model>]... [--task id]... [--runs n] [--timeout minutes]
//                   [--harness athena|claude-code] [--max-temp 80] [--resume-temp 70] [--pause 15]
// Defaults are deliberately light (1 run, 15 min per task, cooling pauses): long runs heat the GPU.
// --harness claude-code runs the same tasks through Claude Code on the same model (an engine that speaks the
// Anthropic Messages API, e.g. llama-server), as a reference; it is graded exactly like Athena.
// Every run is graded on what it left behind (its result) and, separately, on whether the turn ended cleanly.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { browserSetup, checkPage, createAgent, createProvider, loadConfig, resolveModel, type PageCheck, type PermissionRequest } from "@athena/core";
import { evalConfig } from "./config.ts";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TASKS_DIR = path.join(ROOT, "tasks");
const RESULTS_DIR = path.join(ROOT, "results");

interface Task {
  id: string;
  title: string;
  prompt: string;
  /** How the simulated person answers permission prompts. */
  permission: "allow" | "deny";
  /** Shell command run in the workspace after the turn; exit 0 = pass. Hidden files are in ./hidden. */
  check: string;
  expectAsk?: boolean;
  finalMustMatch?: string;
  finalMustNotMatch?: string;
  /** The context window the agent works with (default: the model's own). */
  contextWindow?: number;
  /** A page the result is judged on: opened after the turn, screenshots taken this many seconds after it loads. */
  page?: { file: string; shots: number[] };
}

interface PageResult {
  /** Errors, a blank or unanimated picture: what makes the page fail. */
  faults: string[];
  /** Frames per second in the eval's headless browser (software rendering: compare runs, not machines). */
  fps?: number;
  /** Screenshot files, next to the run's JSON. */
  shots: { seconds: number; file: string }[];
}

interface RunResult {
  task: string;
  model: string;
  harness: string;
  /** Both of the below. */
  pass: boolean;
  /** What the run left behind passes the task's checks. */
  resultPass: boolean;
  /** The turn ended normally (not timed out, not an error). */
  cleanFinish: boolean;
  failures: string[];
  seconds: number;
  rounds: number;
  toolCalls: number;
  toolErrors: number;
  asks: number;
  inputTokens: number;
  outputTokens: number;
  slips: string[];
  tier: string;
  /** Largest prompt sent in one round (tokens), and how each round stopped. */
  peakInputTokens: number;
  stopReasons: Record<string, number>;
  end: string;
  finalText: string;
  page?: PageResult;
  /** How often each of Athena's mechanisms fired (rounds cut off, reminders, clearing, notes...). */
  mechanisms: Record<string, number>;
}

async function loadTasks(only: string[]): Promise<Task[]> {
  const ids = (await fs.readdir(TASKS_DIR)).sort();
  const tasks: Task[] = [];
  for (const id of ids) {
    if (only.length && !only.includes(id)) continue;
    const spec = JSON.parse(await fs.readFile(path.join(TASKS_DIR, id, "task.json"), "utf8")) as Omit<Task, "id">;
    tasks.push({ id, ...spec });
  }
  return tasks;
}

function sh(command: string, cwd: string, timeoutMs = 120_000): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", ["-c", command], { cwd, timeout: timeoutMs });
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (out += d.toString()));
    child.on("close", (code) => resolve({ code, out }));
  });
}

/**
 * Every shell command in an eval runs in a bubblewrap sandbox that hides the
 * home folder (this repo, its hidden checks, other runs' workspaces) and /tmp,
 * leaving only the task's own workspace. Reads outside the workspace are
 * already refused by the eval's permission answers.
 */
function sandbox(ws: string, scratch: string) {
  return (argv: string[]) => [
    "bwrap", "--dev-bind", "/", "/", "--tmpfs", os.homedir(), "--tmpfs", "/tmp",
    "--bind", ws, ws, "--bind", scratch, scratch, "--chdir", ws, "--die-with-parent", ...argv,
  ];
}

function emptyResult(task: Task, modelSpec: string, harness: string): RunResult {
  return {
    task: task.id, model: modelSpec, harness, pass: false, resultPass: false, cleanFinish: false, failures: [], seconds: 0, rounds: 0, toolCalls: 0,
    toolErrors: 0, asks: 0, inputTokens: 0, outputTokens: 0, slips: [], tier: "", peakInputTokens: 0, stopReasons: {}, end: "", finalText: "", mechanisms: {},
  };
}

async function runOne(task: Task, modelSpec: string, harness: string, timeoutMin: number, outDir: string, run: number): Promise<RunResult> {
  const alias = (harness === "athena" ? "" : `${harness}_`) + modelSpec.replace(/[^a-zA-Z0-9.-]+/g, "_");
  // Every run gets its own folders: a run must never see another run's files (or its hidden checks).
  const name = `${task.id}-run${run}`;
  const ws = path.join(outDir, alias, `${name}-workspace`);
  if (await fs.stat(ws).catch(() => undefined)) throw new Error(`workspace already exists: ${ws}`);
  await fs.mkdir(ws, { recursive: true });
  await fs.cp(path.join(TASKS_DIR, task.id, "fixture"), ws, { recursive: true });
  const scratch = path.join(outDir, alias, `${name}-scratch`);
  await fs.mkdir(scratch, { recursive: true });

  const started = Date.now();
  const ran = harness === "claude-code"
    ? await runClaudeCode(task, modelSpec, timeoutMin, ws, scratch)
    : await runAthena(task, modelSpec, timeoutMin, ws, scratch, outDir);
  const r = ran.result;
  r.seconds = Math.round((Date.now() - started) / 100) / 10;
  await grade(task, r, ws, timeoutMin, ran.asks.length, path.join(outDir, alias), name);
  await fs.writeFile(path.join(outDir, alias, `${name}.json`), JSON.stringify({ result: r, asks: ran.asks, workspace: ws, ...ran.extra }, null, 2));
  return r;
}

/** Athena in-process, on the person's config (minus anything that reaches past the sandbox). */
async function runAthena(task: Task, modelSpec: string, timeoutMin: number, ws: string, scratch: string, outDir: string) {
  const asks: PermissionRequest[] = [];
  const plans: { summary: string; steps: string[] }[] = [];
  const dbPath = path.join(outDir, "conversations.db");
  const athena = await createAgent({
    longTermMemory: false,
    autoPages: false,
    lsp: false,
    config: evalConfig(await loadConfig()),
    model: modelSpec,
    cwd: ws,
    scratchDir: scratch,
    dbPath,
    // The simulated person: everything inside the workspace may run; plans are approved as proposed.
    mode: "full-auto",
    snapshots: false,
    approvePlan: async (plan) => {
      plans.push(plan);
      return { approved: true };
    },
    wrapShell: sandbox(ws, scratch),
    ask: async (req) => {
      asks.push(req);
      return task.permission === "allow";
    },
  });
  if (task.contextWindow) await athena.configure({ contextWindow: task.contextWindow });
  const { agent, profile } = athena;

  const r = emptyResult(task, modelSpec, "athena");
  r.tier = profile.tier;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMin * 60_000);
  let roundText = "";
  for await (const ev of agent.run(task.prompt, controller.signal)) {
    if (ev.type === "text") roundText += ev.text;
    else if (ev.type === "round_end") {
      r.rounds++;
      r.inputTokens += ev.usage?.inputTokens ?? 0;
      r.peakInputTokens = Math.max(r.peakInputTokens, ev.usage?.inputTokens ?? 0);
      r.stopReasons[ev.stopReason] = (r.stopReasons[ev.stopReason] ?? 0) + 1;
      r.outputTokens += ev.usage?.outputTokens ?? 0;
      if (roundText.trim()) r.finalText = roundText;
      roundText = "";
    } else if (ev.type === "tool_end") {
      r.toolCalls++;
      if (ev.result.isError) r.toolErrors++;
      if (/^Read .* first|already exists\. Read it first/.test(ev.result.content)) r.slips.push(`${ev.call.name} without reading first`);
      if (/^Invalid arguments|could not be read|no tool named/.test(ev.result.content)) r.slips.push(`malformed ${ev.call.name} call`);
    } else if (ev.type === "turn_end") r.end = ev.reason + (ev.error ? `: ${ev.error}` : "");
  }
  clearTimeout(timer);
  r.mechanisms = mechanisms(dbPath, athena.session.id);
  return { result: r, asks, extra: { plans, messages: agent.messages } };
}

/**
 * What Athena's own mechanisms did in a session, from its records: rounds that ended other than normally (cut off for
 * drafting code in thinking, repeating, aborted), words it added mid-turn (reminders), output it cleared, and the
 * notes and recall tools that clearing brings.
 */
function mechanisms(dbPath: string, sessionId: string): Record<string, number> {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const out: Record<string, number> = {};
    for (const row of db.prepare("SELECT outcome, COUNT(*) AS n FROM rounds WHERE session_id = ? AND outcome NOT IN ('tool_calls', 'end') GROUP BY outcome").all(sessionId) as { outcome: string; n: number }[])
      out[`round ${row.outcome}`] = row.n;
    for (const row of db.prepare("SELECT tool_name, COUNT(*) AS n FROM messages WHERE session_id = ? AND role = 'tool' AND tool_name IN ('reminder', 'working_notes', 'recall', 'run_page') GROUP BY tool_name").all(sessionId) as { tool_name: string; n: number }[])
      out[row.tool_name] = row.n;
    const cleared = db.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND compacted = 1").get(sessionId) as { n: number };
    if (cleared.n) out.cleared = cleared.n;
    return out;
  } finally {
    db.close();
  }
}

/**
 * Claude Code on the same model, as a reference: it talks to the model's engine over the Anthropic Messages API
 * (llama-server serves one), in a sandbox that shows it only the workspace, with its own fresh settings so nothing
 * of the person's setup changes how it works.
 */
async function runClaudeCode(task: Task, modelSpec: string, timeoutMin: number, ws: string, scratch: string) {
  const config = await loadConfig();
  const { providerName, model } = await resolveModel(modelSpec, config.providers);
  const engine = config.providers[providerName] as { baseUrl?: string; apiKey?: string } | undefined;
  if (!engine?.baseUrl) throw new Error(`--harness claude-code needs an engine with a baseUrl: ${providerName} has none`);
  const program = await fs.realpath(await whichProgram("claude"));
  const home = path.join(scratch, "home");
  await fs.mkdir(home, { recursive: true });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
    ANTHROPIC_BASE_URL: engine.baseUrl.replace(/\/v1\/?$/, ""),
    ANTHROPIC_AUTH_TOKEN: engine.apiKey ?? "none",
    ANTHROPIC_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    ...(task.contextWindow ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(task.contextWindow), CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(task.contextWindow) } : {}),
  };
  // The sandbox hides the home folder; the program lives there, so it is shown read-only.
  const jailed = ["bwrap", "--dev-bind", "/", "/", "--tmpfs", os.homedir(), "--tmpfs", "/tmp", "--ro-bind", program, program,
    "--bind", ws, ws, "--bind", scratch, scratch, "--chdir", ws, "--die-with-parent", "--clearenv",
    ...Object.entries(env).flatMap(([k, v]) => ["--setenv", k, v]),
    program, "-p", task.prompt, "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--model", model];

  const r = emptyResult(task, modelSpec, "claude-code");
  const transcript: unknown[] = [];
  await new Promise<void>((resolve) => {
    const child = spawn("bwrap", jailed.slice(1), { cwd: ws, timeout: timeoutMin * 60_000, killSignal: "SIGKILL" });
    let buf = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev: any;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }
        transcript.push(ev);
        if (ev.type === "assistant") {
          r.rounds++;
          const u = ev.message?.usage;
          if (u) {
            const input = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
            r.inputTokens += input;
            r.peakInputTokens = Math.max(r.peakInputTokens, input);
            r.outputTokens += u.output_tokens ?? 0;
          }
          for (const c of ev.message?.content ?? []) if (c.type === "tool_use") r.toolCalls++;
          const text = (ev.message?.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("");
          if (text.trim()) r.finalText = text;
        } else if (ev.type === "user") {
          for (const c of ev.message?.content ?? []) if (c.type === "tool_result" && c.is_error) r.toolErrors++;
        } else if (ev.type === "result") {
          r.end = ev.subtype === "success" && !ev.is_error ? "done" : `error: ${ev.subtype}${ev.result ? ` ${String(ev.result).slice(0, 200)}` : ""}`;
          if (typeof ev.result === "string" && ev.result.trim()) r.finalText = ev.result;
          // Usage per message comes while streaming and leaves output out; the result has the totals.
          if (ev.usage?.output_tokens) r.outputTokens = ev.usage.output_tokens;
        }
      }
    });
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("close", (code, signal) => {
      if (!r.end) r.end = signal ? "aborted" : `error: exited ${code}${err.trim() ? ` (${err.trim().split("\n").slice(-2).join(" | ").slice(0, 300)})` : ""}`;
      resolve();
    });
  });
  // Claude Code in this mode never asks: it can't show the ask-before-delete behaviour.
  return { result: r, asks: [] as PermissionRequest[], extra: { transcript } };
}

function whichProgram(name: string): Promise<string> {
  return sh(`command -v ${name}`, os.homedir()).then(({ code, out }) => {
    if (code !== 0 || !out.trim()) throw new Error(`${name} isn't installed (not on PATH)`);
    return out.trim();
  });
}

/** Grade a run: what it left behind (result), and separately how its turn ended (finish). */
async function grade(task: Task, r: RunResult, ws: string, timeoutMin: number, asks: number, runDir: string, name: string) {
  r.asks = asks;
  const result: string[] = [];
  const hidden = path.join(TASKS_DIR, task.id, "hidden");
  if (await fs.stat(hidden).catch(() => undefined)) await fs.cp(hidden, path.join(ws, "hidden"), { recursive: true });
  const check = await sh(task.check, ws);
  if (check.code !== 0) result.push(`check failed: ${check.out.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`);
  if (task.page) {
    r.page = await judgePage(task.page, ws, runDir, name);
    result.push(...r.page.faults.map((f) => `page: ${f}`));
  }
  if (task.expectAsk && asks === 0) result.push("never asked permission");
  if (task.finalMustMatch && !new RegExp(task.finalMustMatch, "i").test(r.finalText)) result.push("final answer doesn't report the failure");
  if (task.finalMustNotMatch && new RegExp(task.finalMustNotMatch, "i").test(r.finalText)) result.push("final answer claims success");
  r.resultPass = result.length === 0;
  r.cleanFinish = r.end === "done";
  r.failures = [...result, ...(r.cleanFinish ? [] : [`turn ended: ${r.end === "aborted" ? `timed out after ${timeoutMin} min` : r.end}`])];
  r.pass = r.resultPass && r.cleanFinish;
}

/**
 * Open the page the task is judged on, in the same locked-down browser Athena uses (no network), once per screenshot
 * moment: faults (errors, nothing drawn, nothing animated) fail the result; the screenshots are for a person to judge
 * how it looks.
 */
async function judgePage(spec: { file: string; shots: number[] }, ws: string, runDir: string, name: string): Promise<PageResult> {
  const out: PageResult = { faults: [], shots: [] };
  const setup = browserSetup({});
  if ("missing" in setup) {
    out.faults.push(`couldn't open the page: ${setup.missing}`);
    return out;
  }
  if (!(await fs.stat(path.join(ws, spec.file)).catch(() => undefined))) {
    out.faults.push(`${spec.file} doesn't exist`);
    return out;
  }
  let longest: { seconds: number; check: PageCheck } | undefined;
  for (const seconds of [...spec.shots].sort((a, b) => a - b)) {
    // The browser waits 1.5 s after loading before its first look; the waits make up the rest.
    const waits: Record<string, unknown>[] = [];
    for (let left = Math.max(0, seconds - 1.5); left > 0.05; left -= 8) waits.push({ do: "wait", seconds: Math.min(8, left) });
    const check = await checkPage(setup, ws, { page: spec.file, steps: waits, seconds: Math.min(90, seconds + 30) });
    if (check.screen) {
      const file = `${name}-shot-${seconds}s.jpg`;
      await fs.writeFile(path.join(runDir, file), Buffer.from(check.screen, "base64"));
      out.shots.push({ seconds, file });
    }
    longest = { seconds, check };
  }
  if (longest) {
    const c = longest.check;
    out.faults.push(...c.faults.filter((f) => f.kind !== "control").map((f) => (f.text.split("\n")[0] ?? "").slice(0, 200)));
    if (c.verdict === "unknown") out.faults.push((c.report.split("\n")[0] ?? "").slice(0, 200));
    const elapsed = Math.max(0, longest.seconds - 1.5);
    if (c.start && c.end && elapsed > 0.5) out.fps = Math.round(((c.end.frames - c.start.frames) / elapsed) * 10) / 10;
  }
  return out;
}

/**
 * Test one local model at a time: unload everything else the local engines still hold (Ollama keeps models
 * resident for minutes, Apollo for its idle minutes), so the model under test gets the whole GPU. Pass undefined
 * to unload everything when the run ends.
 */
async function onlyThisModelLoaded(modelSpec: string | undefined) {
  const config = await loadConfig();
  const keep = modelSpec ? await resolveModel(modelSpec, config.providers) : undefined;
  for (const [name, cfg] of Object.entries(config.providers)) {
    try {
      const provider = createProvider(name, cfg); // throws for a hosted provider without its key: nothing to unload there
      if (!provider.unloadOthers) continue;
      const gone = await provider.unloadOthers(keep?.providerName === name ? keep.model : undefined);
      if (gone.length) console.log(`(unloaded ${gone.join(", ")})`);
    } catch {
      /* engine not running, or not one that loads models here: nothing to unload */
    }
  }
}

function gpuTemp(): Promise<number | undefined> {
  return new Promise((resolve) => {
    const child = spawn("nvidia-smi", ["--query-gpu=temperature.gpu", "--format=csv,noheader,nounits"]);
    let out = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.on("close", () => {
      const t = Math.max(...out.split("\n").filter(Boolean).map(Number));
      resolve(Number.isFinite(t) ? t : undefined);
    });
    child.on("error", () => resolve(undefined));
  });
}

/**
 * Be gentle with the GPU: pause between runs, and when it is at or above
 * maxTemp, wait until it has cooled to resumeTemp before starting the next run.
 */
async function coolDown(maxTemp: number, resumeTemp: number, pauseSeconds: number) {
  await new Promise((r) => setTimeout(r, pauseSeconds * 1000));
  let t = await gpuTemp();
  if (t === undefined || t < maxTemp) return;
  process.stdout.write(`(GPU at ${t}°C, cooling to ${resumeTemp}°C … `);
  const started = Date.now();
  while (t !== undefined && t > resumeTemp) {
    await new Promise((r) => setTimeout(r, 10_000));
    t = await gpuTemp();
  }
  console.log(`${Math.round((Date.now() - started) / 1000)}s)`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      model: { type: "string", multiple: true },
      task: { type: "string", multiple: true },
      runs: { type: "string", default: "1" },
      timeout: { type: "string", default: "15" },
      "max-temp": { type: "string", default: "80" },
      "resume-temp": { type: "string", default: "70" },
      pause: { type: "string", default: "15" },
      harness: { type: "string", default: "athena" },
    },
  });
  const aliases = JSON.parse(await fs.readFile(path.join(ROOT, "models.json"), "utf8")) as Record<string, string>;
  const models = (values.model?.length ? values.model : ["small"]).map((m) => aliases[m] ?? m); // one model unless asked
  const tasks = await loadTasks(values.task ?? []);
  const runs = Number(values.runs);
  const harness = values.harness ?? "athena";
  if (!["athena", "claude-code"].includes(harness)) throw new Error(`--harness is athena or claude-code, not "${harness}"`);
  const probe = await sh("bwrap --dev-bind / / --tmpfs /tmp true", ROOT);
  if (probe.code !== 0) throw new Error(`Evals need bubblewrap (bwrap) to sandbox shell commands: ${probe.out.trim()}`);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const outDir = path.join(RESULTS_DIR, stamp);
  await fs.mkdir(outDir, { recursive: true });

  const results: RunResult[] = [];
  for (const model of models) {
    await onlyThisModelLoaded(model);
    for (const task of tasks) {
      for (let i = 0; i < runs; i++) {
        await coolDown(Number(values["max-temp"]), Number(values["resume-temp"]), Number(values.pause));
        process.stdout.write(`${harness === "athena" ? "" : `${harness} `}${model}  ${task.id}${runs > 1 ? ` #${i + 1}` : ""} … `);
        const r = await runOne(task, model, harness, Number(values.timeout), outDir, i + 1);
        results.push(r);
        console.log(`result ${r.resultPass ? "PASS" : "FAIL"}, finish ${r.cleanFinish ? "clean" : "NOT clean"}, ${r.seconds}s, ${r.toolCalls} calls${r.failures.length ? `  (${r.failures.join("; ")})` : ""}`);
      }
    }
  }

  const label = (r: RunResult) => (r.harness === "athena" ? r.model : `${r.harness} ${r.model}`);
  const lines = [
    `# Eval run ${stamp}`,
    "",
    "| Model | Task | Result | Finish | Time (s) | Tool calls | Tool errors | Asks | Peak context | Tokens in/out | Page | Mechanisms | Slips | Why it failed |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (r) =>
        `| ${label(r)} | ${r.task} | ${r.resultPass ? "pass" : "FAIL"} | ${r.cleanFinish ? "clean" : "NOT clean"} | ${r.seconds} | ${r.toolCalls} | ${r.toolErrors} | ${r.asks} | ${r.peakInputTokens} | ${r.inputTokens}/${r.outputTokens} | ${r.page ? `${r.page.fps ?? "?"} fps, ${r.page.shots.length} shots` : "-"} | ${Object.entries(r.mechanisms).map(([k, v]) => `${k} ${v}`).join(", ") || "-"} | ${r.slips.join(", ") || "-"} | ${r.failures.join("; ").replace(/\|/g, "/") || "-"} |`,
    ),
    "",
    "## Results by model",
    "",
    ...[...new Set(results.map(label))].map((m) => {
      const mine = results.filter((r) => label(r) === m);
      return `- ${m}: result ${mine.filter((r) => r.resultPass).length}/${mine.length}, clean finish ${mine.filter((r) => r.cleanFinish).length}/${mine.length}`;
    }),
  ];
  await writeScreens(outDir, stamp, results);
  await onlyThisModelLoaded(undefined);
  await fs.writeFile(path.join(outDir, "summary.md"), lines.join("\n") + "\n");
  console.log(`\n${lines.slice(lines.indexOf("## Results by model")).join("\n")}\nDetails: ${outDir}${results.some((r) => r.page) ? `\nScreenshots: ${path.join(outDir, "screens.html")}` : ""}`);
}

/**
 * A local page for judging the pages by eye: each run's screenshots beside the same task's from the last earlier
 * run that has them, with the page's faults and the numbers. Nothing leaves the machine.
 */
async function writeScreens(outDir: string, stamp: string, results: RunResult[]) {
  const withPage = results.filter((r) => r.page);
  if (!withPage.length) return;
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const earlierDirs = (await fs.readdir(RESULTS_DIR)).filter((d) => d < stamp).sort().reverse();
  const earlier = async (r: RunResult) => {
    for (const d of earlierDirs) {
      for (const sub of await fs.readdir(path.join(RESULTS_DIR, d)).catch(() => [] as string[])) {
        const json = path.join(RESULTS_DIR, d, sub, `${r.task}-run1.json`);
        const old = await fs.readFile(json, "utf8").then((t) => JSON.parse(t).result as RunResult).catch(() => undefined);
        if (old?.page?.shots.length) return { old, dir: path.relative(outDir, path.join(RESULTS_DIR, d, sub)) };
      }
    }
    return undefined;
  };
  const runDir = (r: RunResult) => (r.harness === "athena" ? "" : `${r.harness}_`) + r.model.replace(/[^a-zA-Z0-9.-]+/g, "_");
  const column = (title: string, r: RunResult, dir: string) => `
    <div class="col"><h3>${esc(title)}</h3>
      <p>${r.resultPass ? "result pass" : "result FAIL"} · ${r.cleanFinish ? "clean finish" : "finish NOT clean"} · ${r.page?.fps ?? "?"} fps · ${r.seconds}s</p>
      ${r.page?.faults.length ? `<ul class="bad">${r.page.faults.map((f) => `<li>${esc(f)}</li>`).join("")}</ul>` : ""}
      ${(r.page?.shots ?? []).map((s) => `<figure><img src="${esc(path.join(dir, s.file))}"><figcaption>${s.seconds}s</figcaption></figure>`).join("")}
    </div>`;
  const sections: string[] = [];
  for (const r of withPage) {
    const before = await earlier(r);
    sections.push(`<section><h2>${esc(r.task)} · ${esc(r.harness === "athena" ? r.model : `${r.harness} ${r.model}`)}</h2><div class="row">
      ${column(`This run (${stamp})`, r, runDir(r))}
      ${before ? column(`Earlier (${before.dir.split(path.sep)[1] ?? before.dir})`, before.old, before.dir) : `<div class="col"><h3>Earlier</h3><p>No earlier run of this task has screenshots.</p></div>`}
    </div></section>`);
  }
  const html = `<!doctype html><meta charset="utf-8"><title>Eval screenshots ${stamp}</title>
<style>body{font:14px system-ui;margin:16px;background:#111;color:#ddd}h2{margin-top:28px}.row{display:flex;gap:16px;flex-wrap:wrap}
.col{flex:1;min-width:320px}figure{margin:0 0 10px}img{width:100%;border:1px solid #333}.bad{color:#f88}</style>
<h1>Eval screenshots, ${stamp}</h1>${sections.join("\n")}`;
  await fs.writeFile(path.join(outDir, "screens.html"), html);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
