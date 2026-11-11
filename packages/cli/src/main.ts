// `athena` — the terminal app, a client of the Athena server (started in the
// background when it isn't running).
//
//   athena [prompt]          interactive app
//   athena -p "prompt"       answer once, plain output, then exit
//   athena serve | stop      start (in the background) or stop the server
//   athena status            is it running, and how
//   athena config [k] [v]    read or change settings

import path from "node:path";
import { parseArgs } from "node:util";
import { loadConfig, MODE_LABELS, PERMISSION_MODES, type PermissionMode } from "@athena/core";
import type { AthenaClient, ServerMessage, SessionDetail, SessionStream } from "@athena/server";
import chalk from "chalk";
import { ensureServer, SERVER_LOG, stopServer } from "./connect.ts";
import { renderMarkdown } from "./markdown.ts";
import { theme } from "./theme.ts";

const HELP = `Usage: athena [options] [prompt]
       athena serve                Start the Athena server in the background (a login service by default)
       athena serve --foreground   Run it in this terminal instead
       athena status               Is the server running, where, and how
       athena remote [on|off]      Reach Athena from your phone anywhere, privately (Tailscale)
       athena stop                 Stop the server
       athena config [key] [value] Read or change settings (same as the web settings page)
       athena account setup        Create the account for the web app (password + authenticator)

Options:
  -m, --model <provider:model>  Model to use, e.g. ollama:qwen3.5:4b
  -p, --print                   Answer the prompt once and exit (plain output)
  -C, --cwd <dir>               Workspace folder (default: current folder)
  -c, --continue                Continue this workspace's last conversation
      --resume <session-id>     Continue a specific conversation
      --mode <mode>             Permission mode for this session:
                                  ask        ask before file changes and commands (default)
                                  auto-edit  file changes run; other commands ask
                                  full-auto  everything runs except deletes and other risky actions
                                  plan       read-only until you approve a plan
  -h, --help                    Show this help

In the app: Shift+Tab cycles the mode, Esc stops a turn, /help lists commands.
With -p nobody can answer questions: permission requests are declined and plans approved.`;

const err = (s: string) => console.error(chalk.hex(theme.error)(s));
const dim = chalk.hex(theme.dim);

/** `athena serve`: start the server without a terminal and return. */
async function serveInBackground(port?: number) {
  const { installService, removeService, systemdAvailable, serviceState } = await import("./service.ts");
  const { BIN_PATH, health, startServerInBackground } = await import("./connect.ts");
  const { DEFAULT_PORT } = await import("@athena/server");
  const config = await loadConfig();
  const p = port ?? config.server?.port ?? DEFAULT_PORT;
  const notes: string[] = [];
  // Start at login unless the config says not to (server.startAtLogin).
  if (port === undefined && (await systemdAvailable())) {
    if (config.server?.startAtLogin === false) notes.push(...(await removeService()));
    else notes.push(...(await installService(BIN_PATH, SERVER_LOG)));
  } else if (config.server?.startAtLogin !== false && process.platform !== "linux") {
    notes.push("Starting at login needs systemd (Linux); the server runs in the background until you stop it or restart the computer.");
  }
  for (const n of notes) console.log(dim(n));
  const running = await health(p);
  const state = await serviceState();
  if (running) {
    const { codeVersion } = await import("@athena/core");
    if ((running.version ?? 0) < codeVersion()) {
      const { ensureServer } = await import("./connect.ts");
      await ensureServer(p);
      console.log(`${chalk.hex(theme.gold).bold("Athena server")} restarted on the new code ${dim(`· http://127.0.0.1:${p}`)}`);
    } else console.log(`${chalk.hex(theme.gold).bold("Athena server")} is already running ${dim(`· http://127.0.0.1:${p}${state.active ? " · as a service" : ""}`)}`);
    if (!state.active && state.installed) console.log(dim("It was started outside the service; after `athena stop` the next start goes through the service."));
    return;
  }
  const how = await startServerInBackground(p);
  console.log(`${chalk.hex(theme.gold).bold("Athena server")} started ${dim(`· http://127.0.0.1:${p} · ${how === "service" ? "as a service (starts at login)" : "in the background"} · log ${SERVER_LOG}`)}`);
}

async function status() {
  const { health } = await import("./connect.ts");
  const { serviceState, systemdAvailable, UNIT_PATH } = await import("./service.ts");
  const { DEFAULT_PORT } = await import("@athena/server");
  const { codeVersion } = await import("@athena/core");
  const config = await loadConfig();
  const port = Number(process.env.ATHENA_PORT) || config.server?.port || DEFAULT_PORT;
  const h = await health(port);
  const svc = (await systemdAvailable()) ? await serviceState() : undefined;
  const ago = (t: number) => {
    const m = Math.round((Date.now() - t) / 60000);
    return m < 60 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} days`;
  };
  const line = (k: string, v: string) => console.log(`${dim(k.padEnd(13))} ${v}`);
  console.log(h ? chalk.hex(theme.teal).bold("● Athena server is running") : chalk.hex(theme.error).bold("○ Athena server is not running"));
  if (h) {
    line("Address", `http://${config.server?.host ?? "127.0.0.1"}:${port}${config.server?.publicOrigin ? `  (people open ${config.server.publicOrigin})` : ""}`);
    if (h.startedAt) line("Up for", ago(h.startedAt));
    line("Code", (h.version ?? 0) < codeVersion() ? chalk.hex(theme.gold)("older than what's installed: `athena serve` restarts it") : "up to date");
    line("Working", h.busy ? "a conversation is mid-reply" : "idle");
  }
  line("Started by", svc?.active ? "the systemd service" : h ? "hand (background or terminal)" : "-");
  line("At login", svc ? (svc.installed && svc.enabled ? `yes (${UNIT_PATH})` : config.server?.startAtLogin === false ? "no (server.startAtLogin is off)" : "not set up yet: run athena serve") : "needs systemd");
  if (svc) line("Logged out", svc.linger ? "keeps running" : "stops (linger is off)");
  const { remoteState } = await import("./remote.ts");
  const remote = await remoteState(port);
  line("Remote", remote.url ? `${remote.url} (Tailscale)` : remote.installed ? "off (athena remote on)" : "off (Tailscale isn't installed: athena remote)");
  line("Log", SERVER_LOG);
}

async function serve(argv: string[]) {
  const { values } = parseArgs({ args: argv, options: { port: { type: "string" }, host: { type: "string" }, foreground: { type: "boolean" } } });
  if (!values.foreground) return serveInBackground(values.port ? Number(values.port) : undefined);
  const { startServer, TOKEN_PATH, DEFAULT_PORT } = await import("@athena/server");
  const config = await loadConfig();
  const host = values.host ?? config.server?.host ?? "127.0.0.1";
  if (host !== "127.0.0.1" && host !== "localhost") {
    console.log(chalk.hex(theme.gold)(`Listening on ${host}: anyone who can reach it and has the token can use Athena on this computer.`));
  }
  let close: (() => Promise<void>) | undefined;
  const shutdown = async () => {
    await close?.();
    process.exit(0);
  };
  const server = await startServer({ config, host, port: values.port ? Number(values.port) : (config.server?.port ?? DEFAULT_PORT), onShutdown: shutdown });
  close = server.close;
  console.log(`${chalk.hex(theme.gold).bold("Athena server")} ${dim(`· ${server.url} · token in ${TOKEN_PATH} · started ${new Date().toISOString()}`)}`);
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// Output piped into something that stops reading (athena status | head) isn't an error.
process.stdout.on("error", (e: NodeJS.ErrnoException) => {
  if (e.code === "EPIPE") process.exit(0);
  throw e;
});

async function main() {
  if (process.argv[2] === "serve") return serve(process.argv.slice(3));
  if (process.argv[2] === "account") {
    const { accountCommand } = await import("./account.ts");
    return accountCommand(process.argv.slice(3));
  }
  if (process.argv[2] === "status") return status();
  if (process.argv[2] === "remote") {
    const { remoteCommand } = await import("./remote.ts");
    const { DEFAULT_PORT } = await import("@athena/server");
    const cfg = await loadConfig();
    process.exitCode = await remoteCommand(process.argv.slice(3), cfg.server?.port ?? DEFAULT_PORT, (t) => console.log(t));
    if (process.argv[3] === "on" || process.argv[3] === "off") {
      // The server reads the address it's reached at from config: restart it if it's running.
      const { health, stopServer, startServerInBackground } = await import("./connect.ts");
      if (await health(cfg.server?.port ?? DEFAULT_PORT)) {
        await stopServer(cfg.server?.port);
        await new Promise((r) => setTimeout(r, 1500));
        await startServerInBackground(cfg.server?.port);
      }
    }
    return;
  }
  if (process.argv[2] === "config") {
    const { configCommand } = await import("./config-command.ts");
    const client = await ensureServer((await loadConfig()).server?.port);
    const r = await configCommand(client, process.argv.slice(3).join(" "));
    (r.tone === "error" ? err : console.log)(r.text);
    if (r.tone === "error") process.exitCode = 1;
    return;
  }
  if (process.argv[2] === "stop") {
    const cfg = await loadConfig();
    console.log((await stopServer(cfg.server?.port)) ? "Stopped the Athena server." : "The Athena server isn't running.");
    return;
  }

  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      model: { type: "string", short: "m" },
      print: { type: "boolean", short: "p" },
      cwd: { type: "string", short: "C" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string" },
      mode: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return console.log(HELP);
  if (values.mode && !PERMISSION_MODES.includes(values.mode as PermissionMode)) {
    err(`Unknown mode "${values.mode}". Choose one of: ${PERMISSION_MODES.join(", ")}.`);
    process.exit(2);
  }

  const config = await loadConfig();
  const model = values.model ?? process.env.ATHENA_MODEL ?? config.defaultModel;
  const resume = values.resume ?? (values.continue ? "latest" : undefined);
  if (!model && !resume) {
    err(`No model chosen. Pass --model ollama:<name>, set ATHENA_MODEL, or set "defaultModel" in ~/.athena/config.json.`);
    process.exit(2);
  }
  const workspace = path.resolve(values.cwd ?? process.cwd());
  const interactive = !values.print && process.stdin.isTTY && process.stdout.isTTY;

  const client = await ensureServer(config.server?.port, () => {
    if (interactive) console.log(dim("Starting the Athena server…"));
  });
  let session: SessionDetail;
  try {
    session = await client.openSession({ workspace, model, mode: values.mode as PermissionMode | undefined, resume });
  } catch (e) {
    err((e as Error).message);
    err(`Server log: ${SERVER_LOG}`);
    process.exit(1);
  }

  const first = positionals.join(" ").trim();
  if (!interactive) {
    const prompt = first || (await readStdin());
    if (!prompt) {
      err("Nothing to do: give a prompt.");
      process.exit(2);
    }
    process.exit(await printOnce(client, session, prompt));
  }

  const { render } = await import("ink");
  const React = await import("react");
  const { App } = await import("./app.tsx");
  const app = render(React.createElement(App, { client, session, resumed: !!resume, initialPrompt: first || undefined }), { exitOnCtrlC: false });
  await app.waitUntilExit();
  process.exit(0);
}

/** One prompt, plain output. Nobody can answer questions, so asks are declined and plans approved. */
async function printOnce(client: AthenaClient, session: SessionDetail, prompt: string): Promise<number> {
  let stream: SessionStream | undefined;
  let text = "";
  let code = 0;
  const flush = () => {
    if (text.trim()) process.stdout.write(renderMarkdown(text.trim()) + "\n");
    text = "";
  };
  return new Promise((resolve) => {
    const onMessage = (msg: ServerMessage) => {
      if (msg.type === "question") {
        const q = msg.question;
        if (q.type === "ask") {
          process.stdout.write(dim(`[declined, no one to ask: ${q.request.summary} (${q.request.reason})]\n`));
          stream?.send({ type: "answer", id: q.id, allow: false });
        } else {
          process.stdout.write(dim(`[plan approved automatically: ${q.plan.summary}]\n${q.plan.steps.map((s, i) => `  ${i + 1}. ${s}`).join("\n")}\n`));
          stream?.send({ type: "plan_answer", id: q.id, approved: true });
        }
        return;
      }
      if (msg.type === "error") {
        process.stderr.write(chalk.hex(theme.error)(msg.message) + "\n");
        code = 1;
        return;
      }
      if (msg.type !== "event") return;
      const ev = msg.event;
      if (ev.type === "text") text += ev.text;
      else if (ev.type === "tool_start") {
        flush();
        process.stdout.write(`${chalk.hex(theme.teal)("●")} ${chalk.bold(ev.call.name)}${dim(`(${JSON.stringify(ev.call.args).slice(0, 80)})`)}\n`);
      } else if (ev.type === "tool_end") {
        const line = ev.result.content.split("\n")[0]!.slice(0, 120);
        process.stdout.write(`  ${dim("⎿")} ${ev.result.isError ? chalk.hex(theme.error)(line) : dim(line)}\n`);
      } else if (ev.type === "mode") process.stdout.write(dim(`[${MODE_LABELS[ev.mode]}: ${ev.reason}]\n`));
      else if (ev.type === "round_end") flush();
      else if (ev.type === "turn_end") {
        flush();
        if (ev.reason === "error") {
          process.stderr.write(chalk.hex(theme.error)(`Error: ${ev.error}`) + "\n");
          code = 1;
        }
        stream?.close();
        resolve(code);
      }
    };
    client
      .connect(session.id, onMessage)
      .then((s) => {
        stream = s;
        s.send({ type: "prompt", text: prompt });
      })
      .catch((e: Error) => {
        err(e.message);
        resolve(1);
      });
  });
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  let data = "";
  for await (const chunk of process.stdin) data += chunk;
  return data.trim();
}

main().catch((e) => {
  err(`athena: ${(e as Error).message}`);
  process.exit(1);
});
