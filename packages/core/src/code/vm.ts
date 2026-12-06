// Code mode's sandbox: a QuickJS interpreter (WebAssembly) where every tool is
// an async function. It has no filesystem, network, process or modules of its
// own; the only way out is a tool call, and each one goes through the agent's
// usual checks (validation, plan mode, permission asks, hooks), the same as a
// call made directly. One VM per conversation, so variables persist between scripts.

import { getQuickJS, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSHandle, type QuickJSRuntime } from "quickjs-emscripten";
import type { ToolResult } from "../tools/types.ts";
import { prepare, ScriptError } from "./transform.ts";

export type CallTool = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;

export interface ScriptRun {
  callTool: CallTool;
  /** Description and input schema of a tool, for help(name). */
  describe: (name: string) => string | undefined;
  signal?: AbortSignal;
}

export interface ScriptOutcome {
  /** The script's value (text as is, anything else as JSON), after its log lines. */
  content: string;
  isError: boolean;
}

/** One stretch of synchronous script code may run this long (an endless loop is stopped, not the script's tool calls). */
const SLICE_MS = 10_000;
const MEMORY_BYTES = 256 * 1024 * 1024;
/** What the model sees of one script's output; the rest stays in its variables. */
const MAX_OUTPUT = 40_000;
const MAX_LOG_LINES = 200;

const IDENT = /^[A-Za-z_$][\w$]*$/;

export class ScriptVM {
  private runtime?: QuickJSRuntime;
  private vm?: QuickJSContext;
  private installed = new Set<string>();
  private reserved = new Set<string>();
  private run?: ScriptRun & { logs: string[]; calls: { name: string; ok: boolean }[] };
  /** When the script code now running started (undefined while nothing runs, e.g. while waiting on a tool). */
  private sliceStart?: number;
  /** Tool calls the VM is waiting on. All must settle before the VM can be freed. */
  private pending = new Set<QuickJSDeferredPromise>();

  /** sliceMs: how long synchronous code may run without waiting on a tool. */
  constructor(private readonly limits: { sliceMs?: number } = {}) {}

  private get sliceMs() {
    return this.limits.sliceMs ?? SLICE_MS;
  }

  private async init(): Promise<QuickJSContext> {
    if (this.vm) return this.vm;
    const QuickJS = await getQuickJS();
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit(MEMORY_BYTES);
    runtime.setMaxStackSize(1024 * 1024);
    runtime.setInterruptHandler(() => !!this.run?.signal?.aborted || (this.sliceStart !== undefined && Date.now() - this.sliceStart > this.sliceMs));
    const vm = runtime.newContext();
    this.runtime = runtime;
    this.vm = vm;
    // JavaScript's own globals can't be replaced by a script's top-level declarations either.
    const builtins = vm.unwrapResult(vm.evalCode("Object.getOwnPropertyNames(globalThis)", "init.js", { type: "global" }));
    for (const n of vm.dump(builtins) as string[]) this.reserved.add(n);
    builtins.dispose();

    const log = vm.newFunction("log", (...args) => {
      const line = args.map((a) => {
        const v = vm.dump(a);
        return typeof v === "string" ? v : JSON.stringify(v);
      });
      const logs = this.run?.logs;
      if (logs && logs.length < MAX_LOG_LINES) logs.push(line.join(" "));
      else if (logs && logs.length === MAX_LOG_LINES) logs.push(`[more log lines left out]`);
    });
    vm.setProp(vm.global, "log", log);
    log.dispose();
    const help = vm.newFunction("help", (name) => vm.newString(this.run?.describe(String(vm.dump(name))) ?? `There is no tool named ${String(vm.dump(name))}.`));
    vm.setProp(vm.global, "help", help);
    help.dispose();
    const tools = vm.newObject();
    vm.setProp(vm.global, "tools", tools);
    tools.dispose();
    for (const n of ["log", "help", "tools"]) this.reserved.add(n);
    return vm;
  }

  /** Make these tools callable (once each; the agent decides at call time whether a call is allowed). */
  private install(vm: QuickJSContext, names: string[]) {
    const tools = vm.getProp(vm.global, "tools");
    for (const name of names) {
      if (this.installed.has(name)) continue;
      this.installed.add(name);
      const fn = vm.newFunction(name, (argHandle?: QuickJSHandle) => this.toolCall(vm, name, argHandle));
      vm.setProp(tools, name, fn);
      if (IDENT.test(name) && !this.reserved.has(name)) {
        vm.setProp(vm.global, name, fn);
        this.reserved.add(name);
      }
      fn.dispose();
    }
    tools.dispose();
  }

  private toolCall(vm: QuickJSContext, name: string, argHandle?: QuickJSHandle): QuickJSHandle {
    const run = this.run;
    const deferred = vm.newPromise();
    this.pending.add(deferred);
    const settle = (fn: () => void) => {
      if (!this.pending.delete(deferred)) return;
      fn();
      this.pump();
    };
    const refuse = (why: string) => settle(() => this.reject(vm, deferred, why));
    const raw = argHandle ? vm.dump(argHandle) : {};
    if (!run) {
      refuse(`${name} was called after its script ended.`);
      return deferred.handle;
    }
    if (run.signal?.aborted) {
      refuse("The script was stopped by the person.");
      return deferred.handle;
    }
    const args = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : undefined;
    const work: Promise<ToolResult> = args ? run.callTool(name, args) : Promise.resolve({ content: `${name} takes one object of arguments, e.g. ${name}({ ... }).`, isError: true });
    work
      .catch((e: Error): ToolResult => ({ content: `${name} failed: ${e.message}`, isError: true }))
      .then((r) => {
        run.calls.push({ name, ok: !r.isError });
        settle(() => {
          const h = r.isError ? vm.newError(r.content) : vm.newString(r.content);
          if (r.isError) deferred.reject(h);
          else deferred.resolve(h);
          h.dispose();
        });
      });
    return deferred.handle;
  }

  private reject(vm: QuickJSContext, deferred: QuickJSDeferredPromise, message: string) {
    const e = vm.newError(message);
    deferred.reject(e);
    e.dispose();
  }

  /** Fail every tool call the VM is waiting on, so the script (and the VM) can finish. */
  private rejectPending(message: string) {
    if (!this.vm) return;
    for (const d of this.pending) this.reject(this.vm, d, message);
    this.pending.clear();
    this.pump();
  }

  /** Run script code (an eval, or the jobs a settled tool call unblocked), timing it for the endless-loop check. */
  private timed<T>(fn: () => T): T {
    this.sliceStart = Date.now();
    try {
      return fn();
    } finally {
      this.sliceStart = undefined;
    }
  }

  private pump() {
    this.timed(() => this.runtime?.executePendingJobs());
  }

  async execute(source: string, tools: string[], run: ScriptRun): Promise<ScriptOutcome> {
    const vm = await this.init();
    this.install(vm, tools);
    let prepared;
    try {
      prepared = prepare(source, this.reserved);
    } catch (e) {
      if (e instanceof ScriptError) return { content: e.message, isError: true };
      throw e;
    }
    const state = { ...run, logs: [] as string[], calls: [] as { name: string; ok: boolean }[] };
    this.run = state;
    const stopped = new Promise<"stopped">((res) => {
      if (run.signal?.aborted) res("stopped");
      run.signal?.addEventListener("abort", () => res("stopped"), { once: true });
    });
    try {
      const evaluated = this.timed(() => vm.evalCode(prepared.code, "script.js", { type: "global" }));
      if (evaluated.error) return this.failure(vm, evaluated.error, state);
      const settled = vm.resolvePromise(evaluated.value);
      evaluated.value.dispose();
      this.pump();
      const result = await Promise.race([settled, stopped]);
      if (result === "stopped") {
        // Its waiting calls fail and any code still running is interrupted, so the script ends now.
        this.rejectPending("The script was stopped by the person.");
        const end = await settled;
        (end.error ?? end.value).dispose();
        return { content: "The script was stopped by the person.", isError: true };
      }
      if (result.error) return this.failure(vm, result.error, state);
      const value = vm.dump(result.value);
      result.value.dispose();
      return { content: this.output(value, state.logs), isError: false };
    } finally {
      this.run = undefined;
    }
  }

  private failure(vm: QuickJSContext, handle: QuickJSHandle, state: { logs: string[]; calls: { name: string; ok: boolean }[] }): ScriptOutcome {
    const err = vm.dump(handle) as { name?: string; message?: string; stack?: string } | string;
    handle.dispose();
    let message = typeof err === "string" ? err : `${err?.name ?? "Error"}: ${err?.message ?? String(err)}`;
    if (typeof err === "object" && err?.name === "InternalError" && err.message === "interrupted") {
      message = this.run?.signal?.aborted ? "The script was stopped by the person." : `The script was stopped: its code ran for over ${this.sliceMs / 1000} seconds without waiting on a tool (an endless loop?).`;
    }
    const line = typeof err === "object" && err?.stack ? err.stack.match(/script\.js:(\d+)/)?.[1] : undefined;
    const where = line ? ` (line ${line})` : "";
    const made = state.calls.length
      ? `\nTool calls it made before failing: ${state.calls.map((c) => `${c.name}${c.ok ? "" : " (failed)"}`).join(", ")}. Their changes stay; check before running it again.`
      : "\nIt made no tool calls.";
    const logs = state.logs.length ? `${state.logs.join("\n")}\n\n` : "";
    return { content: this.cap(`${logs}${message}${where}${made}`), isError: true };
  }

  private output(value: unknown, logs: string[]): string {
    const shown = value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value, null, 2);
    const text = [logs.length ? logs.join("\n") : "", shown].filter(Boolean).join("\n\n");
    return this.cap(text || "(The script finished and returned nothing.)");
  }

  private cap(text: string): string {
    if (text.length <= MAX_OUTPUT) return text;
    return `${text.slice(0, MAX_OUTPUT)}\n[…${text.length - MAX_OUTPUT} more characters not shown. Keep big results in a variable and return the part you need.]`;
  }

  dispose() {
    this.rejectPending("The session ended.");
    this.vm?.dispose();
    this.runtime?.dispose();
    this.vm = undefined;
    this.runtime = undefined;
  }
}
