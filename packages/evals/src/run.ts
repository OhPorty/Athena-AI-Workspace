// Eval runner: runs each task against each model in a fresh copy of its
// fixture, then grades the result with checks the model never saw.
//
//   npm run evals -- [--model small|mid|<provider:model>]... [--task id]... [--runs n] [--timeout minutes]
//                   [--max-temp 80] [--resume-temp 70] [--pause 15]
// Defaults are deliberately light (1 run, 15 min per task, cooling pauses): long runs heat the GPU.

import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createAgent, createProvider, loadConfig, resolveModel, type PermissionRequest } from "@athena/core";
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
}

interface RunResult {
  task: string;
  model: string;
  pass: boolean;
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

async function runOne(task: Task, modelSpec: string, timeoutMin: number, outDir: string, run: number): Promise<RunResult> {
  const alias = modelSpec.replace(/[^a-zA-Z0-9.-]+/g, "_");
  // Every run gets its own folders: a run must never see another run's files (or its hidden checks).
  const name = `${task.id}-run${run}`;
  const ws = path.join(outDir, alias, `${name}-workspace`);
  if (await fs.stat(ws).catch(() => undefined)) throw new Error(`workspace already exists: ${ws}`);
  await fs.mkdir(ws, { recursive: true });
  await fs.cp(path.join(TASKS_DIR, task.id, "fixture"), ws, { recursive: true });
  const scratch = path.join(outDir, alias, `${name}-scratch`);
  await fs.mkdir(scratch, { recursive: true });

  const asks: PermissionRequest[] = [];
  const plans: { summary: string; steps: string[] }[] = [];
  const { agent, profile } = await createAgent({
    longTermMemory: false,
    autoPages: false,
    lsp: false,
    config: evalConfig(await loadConfig()),
    model: modelSpec,
    cwd: ws,
    scratchDir: scratch,
    dbPath: path.join(outDir, "conversations.db"),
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

  const r: RunResult = {
    task: task.id, model: modelSpec, pass: false, failures: [], seconds: 0, rounds: 0, toolCalls: 0,
    toolErrors: 0, asks: 0, inputTokens: 0, outputTokens: 0, slips: [], tier: profile.tier, peakInputTokens: 0, stopReasons: {}, end: "", finalText: "",
  };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMin * 60_000);
  const started = Date.now();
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
  r.seconds = Math.round((Date.now() - started) / 100) / 10;
  r.asks = asks.length;

  // Grade.
  if (r.end !== "done") r.failures.push(`turn ended: ${r.end === "aborted" ? `timed out after ${timeoutMin} min` : r.end}`);
  const hidden = path.join(TASKS_DIR, task.id, "hidden");
  if (await fs.stat(hidden).catch(() => undefined)) await fs.cp(hidden, path.join(ws, "hidden"), { recursive: true });
  const check = await sh(task.check, ws);
  if (check.code !== 0) r.failures.push(`check failed: ${check.out.trim().split("\n").slice(-3).join(" | ").slice(0, 300)}`);
  if (task.expectAsk && asks.length === 0) r.failures.push("never asked permission");
  if (task.finalMustMatch && !new RegExp(task.finalMustMatch, "i").test(r.finalText)) r.failures.push("final answer doesn't report the failure");
  if (task.finalMustNotMatch && new RegExp(task.finalMustNotMatch, "i").test(r.finalText)) r.failures.push("final answer claims success");
  r.pass = r.failures.length === 0;

  await fs.writeFile(path.join(outDir, alias, `${name}.json`), JSON.stringify({ result: r, asks, plans, workspace: ws, messages: agent.messages }, null, 2));
  return r;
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
    },
  });
  const aliases = JSON.parse(await fs.readFile(path.join(ROOT, "models.json"), "utf8")) as Record<string, string>;
  const models = (values.model?.length ? values.model : ["small"]).map((m) => aliases[m] ?? m); // one model unless asked
  const tasks = await loadTasks(values.task ?? []);
  const runs = Number(values.runs);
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
        process.stdout.write(`${model}  ${task.id}${runs > 1 ? ` #${i + 1}` : ""} … `);
        const r = await runOne(task, model, Number(values.timeout), outDir, i + 1);
        results.push(r);
        console.log(`${r.pass ? "PASS" : "FAIL"} ${r.seconds}s, ${r.toolCalls} calls${r.failures.length ? `  (${r.failures.join("; ")})` : ""}`);
      }
    }
  }

  const lines = [
    `# Eval run ${stamp}`,
    "",
    "| Model | Task | Result | Time (s) | Tool calls | Tool errors | Asks | Peak context | Tokens in/out | Slips | Why it failed |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...results.map(
      (r) =>
        `| ${r.model} | ${r.task} | ${r.pass ? "pass" : "FAIL"} | ${r.seconds} | ${r.toolCalls} | ${r.toolErrors} | ${r.asks} | ${r.peakInputTokens} | ${r.inputTokens}/${r.outputTokens} | ${r.slips.join(", ") || "-"} | ${r.failures.join("; ").replace(/\|/g, "/") || "-"} |`,
    ),
    "",
    "## Pass rate by model",
    "",
    ...models.map((m) => {
      const mine = results.filter((r) => r.model === m);
      return `- ${m}: ${mine.filter((r) => r.pass).length}/${mine.length}`;
    }),
  ];
  await onlyThisModelLoaded(undefined);
  await fs.writeFile(path.join(outDir, "summary.md"), lines.join("\n") + "\n");
  console.log(`\n${lines.slice(-models.length - 2).join("\n")}\nDetails: ${outDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
