// `athena` — the terminal app. For now it runs the engine in-process; once the
// server exists (phase 7) it talks to the same engine over the API instead.

import path from "node:path";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  Agent,
  buildSystemPrompt,
  coreTools,
  createProvider,
  loadConfig,
  resolveModel,
  type AgentEvent,
  type PermissionRequest,
} from "@athena/core";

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

Options:
  -m, --model <provider:model>  Model to use, e.g. ollama:qwen3.5:4b
  -p, --print                   Answer the prompt once and exit (no chat)
  -C, --cwd <dir>               Workspace folder (default: current folder)
      --ctx <tokens>            Context window for engines that need one set
  -h, --help                    Show this help

Chat commands: /exit, /clear, /help`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      print: { type: "boolean", short: "p" },
      cwd: { type: "string", short: "C" },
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
  const { providerName, model } = resolveModel(spec, config.providers);
  const providerCfg = config.providers[providerName];
  if (!providerCfg) throw new Error(`Unknown provider "${providerName}"`);
  const provider = createProvider(providerName, providerCfg);
  const cwd = path.resolve(values.cwd ?? process.cwd());
  const contextWindow = values.ctx ? Number(values.ctx) : config.contextWindow;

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

  const agent = new Agent({
    provider,
    model,
    tools: coreTools,
    cwd,
    contextWindow,
    systemPrompt: await buildSystemPrompt({ cwd, model: `${providerName}:${model}` }),
    ask,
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

  console.log(`${c.bold("Athena")} ${c.dim(`· ${providerName}:${model} · ${cwd}`)}`);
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
    if (line === "/clear") {
      agent.messages.splice(1);
      console.log(c.dim("Conversation cleared."));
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
      case "turn_end":
        newline();
        if (ev.reason === "aborted") write(c.yellow("Stopped.\n"));
        if (ev.reason === "error") write(c.red(`Error: ${ev.error}\n`));
        write("\n");
        break;
    }
  }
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
