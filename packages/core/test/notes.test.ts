import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makeNotesTool, markdownToNote, NoteConflict, NoteStore, noteToMarkdown } from "../src/notes/notes.ts";

const store = () => new NoteStore(path.join(mkdtempSync(path.join(os.tmpdir(), "athena-notes-")), "a.db"));

describe("notes", () => {
  it("convert between Markdown and the editor's HTML, checklists and tables included", () => {
    const html = markdownToNote("# Trip\n\n- [x] Book flights\n- [ ] Pack\n\n| Day | Plan |\n|---|---|\n| 1 | Museum |\n\n<script>alert(1)</script>");
    expect(html).toContain('data-type="taskList"');
    expect(html).toContain('data-checked="true"');
    expect(html).not.toContain("<script");
    const md = noteToMarkdown(html);
    expect(md).toContain("# Trip");
    expect(md).toContain("- [x] Book flights");
    expect(md).toContain("- [ ] Pack");
    expect(md).toContain("| Day | Plan |\n| --- | --- |\n| 1 | Museum |");
  });

  it("are private unless shared, view or edit per share, and detect conflicting saves", () => {
    const s = store();
    const n = s.create("alice", "Recipes", "<p>Soup</p>");
    expect(s.list("bob")).toEqual([]);
    s.setShares(n.id, [{ accountId: "bob", canEdit: false }, { accountId: "cara", canEdit: true }]);
    expect(s.list("bob")[0]).toMatchObject({ title: "Recipes", access: "view", shared: true });
    expect(s.list("cara")[0]!.access).toBe("edit");
    expect(s.list("alice")[0]).toMatchObject({ access: "owner", shared: true, excerpt: "Soup" });
    const v2 = s.update(n.id, { html: "<p>Soup and bread</p>" }, "cara", 1);
    expect(v2.version).toBe(2);
    expect(() => s.update(n.id, { html: "<p>stale</p>" }, "alice", 1)).toThrow(NoteConflict);
  });

  it("the tool lets Athena list, search, read, create and change notes, but not view-only ones", async () => {
    const s = store();
    const mine = makeNotesTool(s, { accountId: "alice" });
    const ctx = {} as never;
    expect((await mine.run({ action: "create", title: "Groceries", content: "- [ ] Milk\n- [ ] Eggs" }, ctx)).content).toContain('Created the note "Groceries"');
    expect((await mine.run({ action: "append", note: "groceries", content: "- [ ] Bread" }, ctx)).content).toContain("Added to");
    const read = await mine.run({ action: "read", note: "Groceries" }, ctx);
    expect(read.content).toContain("- [ ] Milk");
    expect(read.content).toContain("Bread");
    expect((await mine.run({ action: "search", query: "eggs" }, ctx)).content).toContain("Groceries");
    const id = s.list("alice")[0]!.id;
    s.setShares(id, [{ accountId: "bob", canEdit: false }]);
    const bob = makeNotesTool(s, { accountId: "bob" });
    expect((await bob.run({ action: "list" }, ctx)).content).toContain("view only");
    expect((await bob.run({ action: "replace", note: "Groceries", content: "x" }, ctx)).isError).toBe(true);
  });
});
