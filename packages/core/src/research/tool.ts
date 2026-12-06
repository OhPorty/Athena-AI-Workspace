// The research tool: a checked, cited answer from the web, saved on the
// Research page and as research/<topic>.html in the workspace. By default it
// runs as part of the reply; with research.inBackground set it starts on the
// server and the conversation hears back when it finishes.

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { AthenaConfig } from "../config.ts";
import type { Provider } from "../providers/types.ts";
import type { Tool } from "../tools/types.ts";
import { researchDeps, type ResearchSettings } from "./deps.ts";
import { DEPTHS, runResearch, type Depth, type ResearchRun } from "./pipeline.ts";
import { reportHtml, reportSummary } from "./report.ts";
import type { ResearchStore } from "./store.ts";

export function newRun(question: string, depth: Depth, extra: Partial<ResearchRun> = {}): ResearchRun {
  return {
    id: randomUUID().slice(0, 12),
    question: question.trim().slice(0, 2000),
    depth,
    status: "queued",
    stage: "queued",
    detail: "Waiting to start",
    events: [],
    plan: [],
    sources: [],
    claims: [],
    disputes: [],
    gaps: [],
    suggestions: [],
    report: "",
    createdAt: Date.now(),
    ...extra,
  };
}

const slug = (q: string) =>
  q
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60) || "research";

/** Save the report into the workspace as research/<topic>.html (a new name if that one is taken by another question). */
export async function saveReportFile(run: ResearchRun, workspace: string): Promise<string> {
  const dir = path.join(workspace, "research");
  await fs.mkdir(dir, { recursive: true });
  let name = `${slug(run.searchQuestion ?? run.question)}.html`;
  for (let i = 2; ; i++) {
    const existing = await fs.readFile(path.join(dir, name), "utf8").catch(() => undefined);
    if (existing === undefined || existing.includes(`<title>${run.question.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")}</title>`)) break;
    name = `${slug(run.question)}-${i}.html`;
  }
  await fs.writeFile(path.join(dir, name), reportHtml(run));
  return `research/${name}`;
}

export function researchResult(run: ResearchRun, file?: string): { content: string; isError?: boolean; page?: { path: string; title: string } } {
  if (run.status !== "done") return { content: reportSummary(run), isError: run.status === "error" };
  const verified = run.claims.filter((c) => c.supported && !c.inherited).length;
  const read = run.sources.filter((s) => s.status === "read").length;
  return {
    content:
      `Research finished: ${read} pages read, ${verified} claims verified.\n\n${run.report}\n\n` +
      (file ? `The full report with sources is saved as ${file} and shown to the person. ` : "") +
      "Answer from these checked findings and say what wasn't established; don't add facts that aren't in them.",
    ...(file ? { page: { path: file, title: run.question } } : {}),
  };
}

export function makeResearchTool(opts: {
  store: ResearchStore;
  accountId?: string;
  /** Where to save the report file; none for folders on another computer (the report stays on the Research page). */
  workspace?: string;
  config: AthenaConfig;
  /** The conversation's current model (it can change mid-conversation). */
  current: () => { provider: Provider; model: string; spec: string; contextWindow: number };
  /** Set by the server: start a run in the background instead. */
  startInBackground?: (question: string, depth: Depth) => Promise<string>;
  /** This person's choice; else config research.inBackground. */
  inBackground?: boolean;
}): Tool {
  const settings: ResearchSettings = (opts.config as AthenaConfig & { research?: ResearchSettings }).research ?? {};
  return {
    name: "research",
    readOnly: false,
    description:
      "Research a question on the web properly: Athena searches, reads the pages, checks every claim against a quote from its page, compares sources, and writes a cited report (saved as research/<topic>.html and shown to the person). " +
      "Use it when the person asks you to research or look into something in depth; for a quick fact, web_search is enough. Takes a few minutes.",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question to research, complete and specific" },
        depth: { type: "string", enum: ["quick", "standard", "thorough"], description: "How many searches and pages (default standard)" },
      },
      required: ["question"],
    },
    async run(args, ctx) {
      const question = String(args.question ?? "").trim();
      if (!question) return { content: "Give the question to research.", isError: true };
      const depth = (Object.keys(DEPTHS).includes(String(args.depth)) ? args.depth : "standard") as Depth;
      if ((opts.inBackground ?? settings.inBackground) && opts.startInBackground) {
        const id = await opts.startInBackground(question, depth);
        return { content: `Research started in the background (id ${id}). The person can follow it on the Research page; the result will come back to this conversation when it's done. Tell them it's underway.` };
      }
      const cur = opts.current();
      const run = newRun(question, depth, { accountId: opts.accountId, workspace: opts.workspace, model: cur.spec });
      opts.store.save(run);
      const deps = await researchDeps({
        config: opts.config,
        provider: cur.provider,
        model: cur.model,
        contextWindow: cur.contextWindow,
        signal: ctx.signal,
        progress: (r) => {
          opts.store.save(r);
          ctx.progress?.(r.detail);
        },
      });
      await runResearch(run, deps);
      let file: string | undefined;
      if (run.status === "done" && opts.workspace) {
        file = await saveReportFile(run, opts.workspace);
        run.reportFile = file;
        opts.store.save(run);
      }
      return researchResult(run, file);
    },
  };
}
