// `athena` — the terminal app. For now it runs the engine in-process; once the
// server exists (phase 7) it talks to the same engine over the API instead.

import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import { createAgent, loadConfig, MODE_LABELS, PERMISSION_MODES, type AgentEvent, type PermissionMode, type PermissionRequest, type PlanDecision, type PlanStep } from "@athena/core";

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (open: string, close: string) => (s: string) => (color ? `\x1b[${open}m${s}\x1b[${close}m` : s);
const c = {
  dim: paint("2", "22"),
  bold: paint("1", "22"),
  red: paint("31", "39"),
  green: paint("32", "39"),
  yellow: paint("33", "39"),
  cyan: paint("36", "39"),
};

const HELP = `Usage: athena [options] [prompt]
       athena serve [--port <n>]     Start the Athena server (the web app and clients connect to it)

Options:
  -m, --model <provider:model>  Model to use, e.g. ollama:qwen3.5:4b
  -p, --print                   Answer the prompt once and exit (no chat)
  -C, --cwd <dir>               Workspace folder (default: current folder)
  -c, --continue                Continue this workspace's last conversation
      --resume <session-id>     Continue a specific conversation
      --mode <mode>             Permission mode for this session:
                                  ask        ask before file changes and commands (default)
                                  auto-edit  file changes run; other commands ask
                                  full-auto  everything runs except deletes and other risky actions
                                  plan       read-only until you approve a plan
      --ctx <tokens>            Context window for engines that need one set
  -h, --help                    Show this help

Chat commands:
  /mode [name]   show or change this session's permission mode
  /undo          put files back as they were before the last request that changed them
  /clear         start a new conversation (the old one stays saved)
  /exit, /help`;

async function serve(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { port: { type: "string" }, host: { type: "string" } } });
  const { startServer, TOKEN_PATH, DEFAULT_PORT } = await import("@athena/server");
  const config = await loadConfig();
  const host = values.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost") {
    console.log(c.yellow(`Listening on ${host}: anyone who can reach it and has the token can use Athena on this computer.`));
  }
  const server = await startServer({ config, host, port: values.port ? Number(values.port) : DEFAULT_PORT });
  console.log(`${c.bold("Athena server")} ${c.dim(`· ${server.url} · token in ${TOKEN_PATH}`)}`);
  const shutdown = async () => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

async function main() {
  if (process.argv[2] === "serve") return serve(process.argv.slice(3));
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      print: { type: "boolean", short: "p" },
      cwd: { type: "string", short: "C" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string" },
      mode: { type: "string" },
      ctx: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(HELP);

  const config = await loadConfig();
  const spec = values.model ?? process.env.ATHENA_MODEL ?? config.defaultModel;
  if (!spec) {
    console.error(`No model chosen. Pass --model ollama:<name>, set ATHENA_MODEL, or set "defaultModel" in ~/.athena/config.json.`);
    process.exit(2);
  }
  if (values.mode && !PERMISSION_MODES.includes(values.mode as PermissionMode)) {
    console.error(`Unknown mode "${values.mode}". Choose one of: ${PERMISSION_MODES.join(", ")}.`);
    process.exit(2);
  }
  const cliMode = values.mode as PermissionMode | undefined;
  const cwd = path.resolve(values.cwd ?? process.cwd());
  if (values.ctx) config.contextWindow = Number(values.ctx);

  const interactive = !values.print && process.stdin.isTTY;
  const rl = process.stdin.isTTY ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;

  const ask = async (req: PermissionRequest): Promise<boolean> => {
    process.stdout.write(`\n${c.yellow("⚠ Permission needed")} ${c.dim(`(${req.tool})`)}\n  ${req.summary}\n  ${c.dim(req.reason)}\n`);
    if (!rl) {
      process.stdout.write(c.dim("  No one to ask (not a terminal), so declined.\n"));
      return false;
    }
    const answer = (await rl.question("  Allow? [y/N] ")).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  };

  const approvePlan = async (plan: { summary: string; steps: string[] }): Promise<PlanDecision> => {
    process.stdout.write(`\n${c.cyan("◆ Plan")} ${plan.summary}\n${plan.steps.map((st, i) => `  ${i + 1}. ${st}`).join("\n")}\n`);
    if (!rl) {
      process.stdout.write(c.dim("  Approved automatically (no one to ask).\n"));
      return { approved: true };
    }
    const answer = (await rl.question("  Approve? [y = yes / n = no / or type what to change] ")).trim();
    if (/^(y|yes)$/i.test(answer)) return { approved: true };
    if (/^(n|no)?$/i.test(answer)) return { approved: false };
    return { approved: false, feedback: answer };
  };

  const resume = values.resume ?? (values.continue ? "latest" : undefined);
  let { agent, profile, providerName, model, session, contextWindow, resumed, setMode, undo } = await createAgent({
    model: spec, cwd, ask, approvePlan, config, resume, mode: cliMode,
  });

  const runTurn = async (prompt: string) => {
    const controller = new AbortController();
    const onSigint = () => controller.abort();
    process.on("SIGINT", onSigint);
    rl?.on("SIGINT", onSigint);
    try {
      await render(agent.run(prompt, controller.signal));
    } finally {
      process.off("SIGINT", onSigint);
      rl?.off("SIGINT", onSigint);
    }
  };

  const first = positionals.join(" ").trim();
  if (!interactive) {
    const prompt = first || (await readStdin());
    if (!prompt) {
      console.error("Nothing to do: give a prompt.");
      process.exit(2);
    }
    await runTurn(prompt);
    rl?.close();
    return;
  }

  console.log(`${c.bold("Athena")} ${c.dim(`· ${providerName}:${model} (${profile.tier}: ${profile.why}, ${Math.round(contextWindow / 1024)}k context) · ${cwd}`)}`);
  console.log(c.dim(`${resumed ? "Continuing" : "Session"} ${session.id}${resumed && session.title ? ` · ${session.title}` : ""}`));
  console.log(c.dim(`Mode: ${MODE_LABELS[agent.mode]}${profile.tier === "small" ? " · small model: plans first and waits for your approval" : ""} (/mode to change)`));
  console.log(c.dim("Type a message. /help for commands, Ctrl+C stops a turn, /exit quits.\n"));
  if (first) await runTurn(first);
  while (true) {
    let line: string;
    try {
      line = (await rl!.question(c.cyan("> "))).trim();
    } catch {
      break; // Ctrl+D / closed
    }
    if (!line) continue;
    if (line === "/exit" || line === "/quit") break;
    if (line === "/help") {
      console.log(HELP);
      continue;
    }
    if (line === "/mode" || line.startsWith("/mode ")) {
      const want = line.slice(5).trim() as PermissionMode;
      if (!want) {
        console.log(`Mode: ${agent.mode} (${MODE_LABELS[agent.mode]}). Options: ${PERMISSION_MODES.join(", ")}.`);
      } else if (!PERMISSION_MODES.includes(want)) {
        console.log(c.red(`Unknown mode "${want}". Choose one of: ${PERMISSION_MODES.join(", ")}.`));
      } else {
        setMode(want);
        console.log(c.dim(`Mode for this session: ${MODE_LABELS[want]}.`));
      }
      continue;
    }
    if (line === "/undo") {
      try {
        const res = await undo();
        if (!res) console.log(c.dim("Nothing to undo in this conversation."));
        else {
          console.log(c.green(`Undid the changes from request ${res.turn}.`));
          if (res.restored.length) console.log(c.dim(`  restored: ${res.restored.join(", ")}`));
          if (res.removed.length) console.log(c.dim(`  removed (created by that request): ${res.removed.join(", ")}`));
          console.log(c.dim("  Run /undo again to go back further."));
        }
      } catch (err) {
        console.log(c.red(`Undo failed: ${(err as Error).message}`));
      }
      continue;
    }
    if (line === "/clear") {
      ({ agent, session, setMode, undo } = await createAgent({ model: spec, cwd, ask, approvePlan, config, mode: agent.mode }));
      console.log(c.dim(`New conversation ${session.id}. The previous one is saved; continue it with --resume.`));
      continue;
    }
    await runTurn(line);
  }
  rl?.close();
}

async function render(events: AsyncIterable<AgentEvent>) {
  let inThinking = false;
  let atLineStart = true;
  const write = (s: string) => {
    process.stdout.write(s);
    if (s.length) atLineStart = s.endsWith("\n");
  };
  const newline = () => {
    if (!atLineStart) write("\n");
  };
  for await (const ev of events) {
    switch (ev.type) {
      case "thinking":
        if (!inThinking) {
          newline();
          write(c.dim("✻ thinking…\n"));
          inThinking = true;
        }
        break;
      case "text":
        inThinking = false;
        write(ev.text);
        break;
      case "tool_start":
        inThinking = false;
        newline();
        write(`${c.green("●")} ${c.bold(ev.call.name)}${c.dim(`(${preview(ev.call.args)})`)}\n`);
        break;
      case "tool_end": {
        const lines = ev.result.content.split("\n");
        const head = lines[0]!.slice(0, 160);
        const more = lines.length > 1 ? c.dim(` (+${lines.length - 1} lines)`) : "";
        write(`  ${c.dim("⎿")} ${ev.result.isError ? c.red(head) : c.dim(head)}${more}\n`);
        break;
      }
      case "plan":
        newline();
        write(renderPlan(ev.steps));
        break;
      case "mode":
        newline();
        write(c.dim(`[${MODE_LABELS[ev.mode]}: ${ev.reason}]\n`));
        break;
      case "turn_end":
        newline();
        if (ev.reason === "aborted") write(c.yellow("Stopped.\n"));
        if (ev.reason === "error") write(c.red(`Error: ${ev.error}\n`));
        write("\n");
        break;
    }
  }
}

function renderPlan(steps: PlanStep[]): string {
  const mark = (st: PlanStep["status"]) => (st === "done" ? c.green("✔") : st === "in_progress" ? c.yellow("▸") : c.dim("○"));
  return steps.map((st) => `  ${mark(st.status)} ${st.status === "done" ? c.dim(st.text) : st.text}`).join("\n") + "\n";
}

function preview(args: Record<string, unknown>): string {
  const main = args.command ?? args.path ?? args.pattern ?? Object.values(args)[0];
  const s = typeof main === "string" ? main : JSON.stringify(main ?? "");
  const one = s.replace(/\s+/g, " ");
  return one.length > 80 ? one.slice(0, 77) + "…" : one;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

main().catch((err) => {
  console.error(c.red(`athena: ${(err as Error).message}`));
  process.exit(1);
});
