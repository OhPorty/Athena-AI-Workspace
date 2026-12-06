import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RemoteHost } from "../remote/host.ts";
import { openTunnel } from "../remote/tunnel.ts";
import type { CheckBook } from "../checks/book.ts";
import { together } from "../checks/run.ts";
import { isInside, resolvePath } from "../tools/paths.ts";
import { fail, ok, type Tool } from "../tools/types.ts";
import { defaultTarget, PageRuns } from "./check.ts";
import type { BrowserSetup, Job } from "./jail.ts";

const ACTIONS = ["click", "key", "type", "move", "wait", "read"];

/** Run a page the model made and see what happens. Locked in, so it never asks. */
export function makeRunPageTool(setup: BrowserSetup, runs = new PageRuns(), book?: CheckBook): Tool {
  return {
    name: "run_page",
    description:
      "Open a page, web app or game from the workspace in a hidden browser and find out what happens: errors with file and line, shader and WebGL problems, missing files, console output, what is drawn, what changed since the last run. Give steps to use it as a person would; without steps a game is clicked and walked in. No network in there.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        page: { type: "string", description: "The .html file (default: the project's index.html)" },
        command: { type: "string", description: 'What starts its server, if it has one, e.g. "node server.js"' },
        steps: {
          type: "array",
          description: 'What to do, e.g. [{"do":"click"},{"do":"key","key":"w","seconds":2},{"do":"read","expression":"document.title"}]',
          items: {
            type: "object",
            properties: {
              do: { type: "string", enum: ACTIONS },
              target: { type: "string", description: "For click and type: a label, text or CSS selector (click without one clicks the middle)" },
              key: { type: "string", description: "For key: held for the seconds given" },
              seconds: { type: "number" },
              text: { type: "string", description: "For type" },
              dx: { type: "number", description: "For move: how far the mouse moves" },
              dy: { type: "number" },
              expression: { type: "string", description: "For read: JavaScript whose value to report" },
            },
            required: ["do"],
          },
        },
      },
    },
    async run(args, ctx) {
      const job: Job = {};
      if (args.page) {
        const abs = resolvePath(ctx.cwd, String(args.page));
        if (!isInside(ctx.cwd, abs)) return fail(`${String(args.page)} is outside the workspace.`);
        job.page = path.relative(ctx.cwd, abs).split(path.sep).join("/");
      }
      const found = defaultTarget(ctx.cwd);
      job.page ??= found?.page;
      if (!job.page) return fail("There is no page to run: give the .html file.");
      const command = args.command ? String(args.command) : job.page === found?.page ? found?.command : undefined;
      if (command) job.command = command;
      if (Array.isArray(args.steps) && args.steps.length) {
        const steps = args.steps as Record<string, unknown>[];
        // Held keys and waits take their time on top.
        const waiting = steps.reduce((n, s) => n + (Number(s.seconds) || 0.3) + 0.8, 0);
        job.steps = steps;
        job.seconds = Math.min(90, 20 + waiting);
      }
      ctx.progress?.(`Running ${job.page}`);
      const [page, results] = await Promise.all([runs.run(setup, ctx.cwd, job, ctx.signal), book?.run(ctx.signal) ?? []]);
      const c = together(page, results, [...(book?.checks ?? [])])!;
      return { ...(c.verdict === "no" ? fail(c.report) : ok(c.report)), pageCheck: c };
    },
  };
}

/**
 * Run a page whose server runs on another computer, in a folder given through athena-connect: Athena's browser opens
 * it there through the connector (see remote/tunnel.ts), and the run is checked and reported as for a page here.
 */
export function makeRemoteRunPageTool(setup: BrowserSetup, host: RemoteHost, runs = new PageRuns()): Tool {
  // The jail's workspace: nothing, the page comes from the other computer.
  const empty = mkdtempSync(path.join(os.tmpdir(), "athena-remote-page-"));
  return {
    name: "run_page",
    description:
      `Open the page a server in ${host.info.machine}'s folder serves, in a hidden browser here, and find out what happens: errors with file and line, shader and WebGL problems, missing files, console output, what is drawn, what changed since the last run. Start the server first (bash, background: true) and give the port it listens on there, as it said. Give steps to use it as a person would; without steps a game is clicked and walked in.`,
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        port: { type: "integer", description: "The port the page's server listens on there, e.g. 3500" },
        path: { type: "string", description: 'The page\'s path on that server (default "/")' },
        steps: {
          type: "array",
          description: 'What to do, e.g. [{"do":"click"},{"do":"key","key":"w","seconds":2},{"do":"read","expression":"document.title"}]',
          items: {
            type: "object",
            properties: {
              do: { type: "string", enum: ACTIONS },
              target: { type: "string", description: "For click and type: a label, text or CSS selector (click without one clicks the middle)" },
              key: { type: "string", description: "For key: held for the seconds given" },
              seconds: { type: "number" },
              text: { type: "string", description: "For type" },
              dx: { type: "number", description: "For move: how far the mouse moves" },
              dy: { type: "number" },
              expression: { type: "string", description: "For read: JavaScript whose value to report" },
            },
            required: ["do"],
          },
        },
      },
      required: ["port"],
    },
    async run(args, ctx) {
      const port = Number(args.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) return fail("Give the port the page's server listens on there.");
      const where = String(args.path ?? "/") || "/";
      let tunnel;
      try {
        tunnel = await openTunnel(host, port);
      } catch (e) {
        return fail((e as Error).message);
      }
      const job: Job = { page: `:${port}${where}`, tunnel: tunnel.socket, path: where };
      if (Array.isArray(args.steps) && args.steps.length) {
        const steps = args.steps as Record<string, unknown>[];
        job.steps = steps;
        job.seconds = Math.min(90, 20 + steps.reduce((n, s) => n + (Number(s.seconds) || 0.3) + 0.8, 0));
      }
      ctx.progress?.(`Running the page on port ${port} of ${host.info.machine}`);
      try {
        const c = await runs.run(setup, empty, job, ctx.signal);
        return { ...(c.verdict === "no" ? fail(c.report) : ok(c.report)), pageCheck: c };
      } finally {
        tunnel.close();
      }
    },
  };
}

