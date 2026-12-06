import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { SessionManager } from "../src/sessions.ts";
import { Scheduler, TaskStore } from "../src/tasks.ts";

// A conversation as the scheduler sees it: its folder, its model, and a prompt that finishes at once.
function conversation(id: string, workspace: string, model: string) {
  const live = {
    id,
    busy: false,
    listeners: new Set<{ send: (m: any) => void }>(),
    configured: [] as string[],
    agent: { session: { workspace, title: "" }, settings: () => ({ model: live.model }) },
    model,
    async configure(u: { model?: string }) {
      if (u.model) (live.configured.push(u.model), (live.model = u.model));
      return { applied: true };
    },
    async prompt() {
      for (const l of live.listeners) l.send({ type: "event", event: { type: "turn_end", reason: "done" } });
    },
  };
  return live;
}

function setup(defaultModel: () => string | undefined) {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "athena-task-"));
  const opened: ReturnType<typeof conversation>[] = [];
  const manager = {
    list: () => [],
    setTitle: () => undefined,
    async get(id: string) {
      return opened.find((c) => c.id === id);
    },
    async open(o: { workspace: string; model?: string }) {
      const c = conversation(`c${opened.length}`, o.workspace, o.model ?? "none");
      opened.push(c);
      return c;
    },
  } as unknown as SessionManager;
  const viewer = { owner: true };
  const scheduler = new Scheduler(new TaskStore(":memory:"), manager, defaultModel, 60_000);
  return { workspace, opened, scheduler, viewer };
}

describe("a task's conversation follows the task", () => {
  it("runs on the model the task has now, not the one it first ran with", async () => {
    const { workspace, opened, scheduler, viewer } = setup(() => "A:default");
    const t = scheduler.create({ prompt: "Check the news", workspace, model: "A:first", schedule: { kind: "once", at: Date.now() + 3_600_000 } }, viewer);
    await scheduler.runNow(t.id, viewer);
    expect(opened[0]!.model).toBe("A:first");
    scheduler.update(t.id, { model: "B:second" }, viewer);
    await scheduler.runNow(t.id, viewer);
    expect(opened).toHaveLength(1); // the same conversation, switched
    expect(opened[0]!.configured).toEqual(["B:second"]);
  });

  it("follows the server's default as it changes, and opens a new conversation when the folder moves", async () => {
    let def = "A:default";
    const { workspace, opened, scheduler, viewer } = setup(() => def);
    const t = scheduler.create({ prompt: "Check the news", workspace, schedule: { kind: "once", at: Date.now() + 3_600_000 } }, viewer);
    await scheduler.runNow(t.id, viewer);
    def = "A:newer";
    await scheduler.runNow(t.id, viewer);
    expect(opened[0]!.configured).toEqual(["A:newer"]);
    const elsewhere = mkdtempSync(path.join(os.tmpdir(), "athena-task-"));
    scheduler.update(t.id, { workspace: elsewhere }, viewer);
    await scheduler.runNow(t.id, viewer);
    expect(opened).toHaveLength(2);
    expect(opened[1]!.agent.session.workspace).toBe(elsewhere);
  });
});
