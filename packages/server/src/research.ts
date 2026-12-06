// Research runs started from the Research page (or from a conversation, when
// research.inBackground is set). One at a time, since they share the GPU;
// the page polls for progress.

import { createProvider, newRun, openResearch, researchDeps, reportHtml, resolveModel, runResearch, saveReportFile, researchResult, type AthenaConfig, type Depth, type ResearchRun, type ResearchStore } from "@athena/core";
import type http from "node:http";

type Send = (status: number, body: unknown) => void;

export class ResearchRunner {
  readonly store: ResearchStore;
  private queue: { run: ResearchRun; thread: ResearchRun[]; done?: (run: ResearchRun) => void }[] = [];
  private active?: { id: string; controller: AbortController };

  constructor(
    dbFile: string,
    private config: AthenaConfig,
  ) {
    this.store = openResearch(dbFile);
    this.store.markInterrupted();
  }

  start(input: { question: string; depth?: string; parentId?: string; model?: string; workspace?: string; sessionId?: string }, owner: string | undefined, done?: (run: ResearchRun) => void): ResearchRun {
    const question = (input.question ?? "").trim();
    if (!question) throw new Error("Type the question you want researched.");
    const depth = (["quick", "standard", "thorough"].includes(String(input.depth)) ? input.depth : "standard") as Depth;
    const model = input.model || this.config.defaultModel;
    if (!model) throw new Error("Choose a model for the research.");
    let thread: ResearchRun[] = [];
    if (input.parentId) {
      thread = this.store.thread(input.parentId).filter((r) => r.accountId === owner);
      if (!thread.length) throw new Error("That research no longer exists.");
      if (thread.some((r) => r.status === "queued" || r.status === "running")) throw new Error("Wait for the research in this thread to finish before asking another follow-up.");
      if (!thread.some((r) => r.status === "done")) throw new Error("There is no finished research here to follow up on.");
    }
    const run = newRun(question, depth, {
      accountId: owner,
      model,
      workspace: input.workspace,
      sessionId: input.sessionId,
      ...(thread.length ? { rootId: thread[0]!.rootId ?? thread[0]!.id, parentId: input.parentId } : {}),
    });
    this.store.save(run);
    this.queue.push({ run, thread, done });
    void this.next();
    return run;
  }

  cancel(id: string): boolean {
    const i = this.queue.findIndex((q) => q.run.id === id);
    if (i >= 0) {
      const [q] = this.queue.splice(i, 1);
      Object.assign(q!.run, { status: "cancelled", stage: "cancelled", detail: "Cancelled", finishedAt: Date.now() });
      this.store.save(q!.run);
      return true;
    }
    if (this.active?.id === id) {
      this.active.controller.abort();
      return true;
    }
    return false;
  }

  private async next() {
    if (this.active) return;
    const job = this.queue.shift();
    if (!job) return;
    const controller = new AbortController();
    this.active = { id: job.run.id, controller };
    try {
      const { providerName, model } = await resolveModel(job.run.model!, this.config.providers);
      const cfg = this.config.providers[providerName];
      if (!cfg) throw new Error(`No engine named "${providerName}" is set up: add it (Settings, Models) or pick a model on one that is.`);
      const deps = await researchDeps({
        config: this.config,
        provider: createProvider(providerName, cfg),
        model,
        signal: controller.signal,
        progress: (r) => this.store.save(r),
      });
      await runResearch(job.run, deps, job.thread);
      if (job.run.status === "done" && job.run.workspace) {
        job.run.reportFile = await saveReportFile(job.run, job.run.workspace).catch(() => undefined);
        this.store.save(job.run);
      }
    } catch (e) {
      Object.assign(job.run, { status: "error", error: (e as Error).message, finishedAt: Date.now() });
      this.store.save(job.run);
    } finally {
      this.active = undefined;
      job.done?.(job.run);
      void this.next();
    }
  }
}

/** /api/research: list, start, read, follow, cancel, delete; and each run's report as a page. */
export function researchRoute(runner: ResearchRunner, owner: string | undefined, method: string, id: string | undefined, sub: string | undefined, body: unknown, res: http.ServerResponse, send: Send) {
  const store = runner.store;
  if (!id) {
    if (method === "GET") {
      // Threads: each first question with its follow-ups.
      const runs = store.list(owner);
      const roots = runs.filter((r) => !r.rootId).reverse();
      return send(200, {
        threads: roots.map((root) => {
          const all = [root, ...runs.filter((r) => r.rootId === root.id)];
          const last = all.at(-1)!;
          return { id: root.id, question: root.question, runs: all.length, status: last.status, detail: last.detail, stage: last.stage, createdAt: root.createdAt, updatedAt: last.finishedAt ?? last.createdAt };
        }),
      });
    }
    if (method === "POST") {
      try {
        return send(200, runner.start(body as { question: string; depth?: string; parentId?: string; model?: string }, owner));
      } catch (e) {
        return send(400, { error: (e as Error).message });
      }
    }
    return send(405, { error: "Method not allowed." });
  }
  const run = store.get(id);
  if (!run || run.accountId !== owner) return send(404, { error: "No such research." });
  if (sub === "thread" && method === "GET") return send(200, { runs: store.thread(id) });
  if (sub === "cancel" && method === "POST") return send(200, { cancelled: runner.cancel(id) });
  if (sub === "report" && method === "GET") {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      // A report is a document: no scripts, nothing loaded from elsewhere, links open outside.
      "content-security-policy": "sandbox allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
    });
    res.end(reportHtml(run));
    return;
  }
  if (!sub && method === "GET") return send(200, run);
  if (!sub && method === "DELETE") {
    for (const r of store.thread(id)) if (r.id === id || r.rootId === id) runner.cancel(r.id);
    store.delete(id);
    return send(200, { deleted: true });
  }
  return send(405, { error: "Method not allowed." });
}

export { researchResult };
