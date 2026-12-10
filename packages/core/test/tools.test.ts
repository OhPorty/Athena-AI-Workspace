import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { editTool, readTool, writeTool } from "../src/tools/files.ts";
import { globTool, grepTool } from "../src/tools/search.ts";
import { bashTool } from "../src/tools/shell.ts";
import type { PermissionRequest, ToolContext } from "../src/tools/types.ts";
import { validateArgs } from "../src/tools/validate.ts";

let dir: string;
let asked: PermissionRequest[];
let answer: boolean;
let ctx: ToolContext;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-test-"));
  asked = [];
  answer = false;
  ctx = {
    cwd: dir,
    readFiles: new Map(),
    allowedRoots: [],
    ask: async (r) => {
      asked.push(r);
      return answer;
    },
  };
});

describe("read / write / edit", () => {
  it("reads numbered lines with offset and limit", async () => {
    await fs.writeFile(path.join(dir, "a.txt"), "one\ntwo\nthree\n");
    expect((await readTool.run({ path: "a.txt" }, ctx)).content).toBe("1\tone\n2\ttwo\n3\tthree");
    const part = await readTool.run({ path: "a.txt", offset: 2, limit: 1 }, ctx);
    expect(part.content).toContain("2\ttwo");
    expect(part.content).toContain("offset 3");
  });

  it("refuses to edit or overwrite a file that was not read", async () => {
    await fs.writeFile(path.join(dir, "a.txt"), "x = 1\n");
    expect((await editTool.run({ path: "a.txt", old_text: "1", new_text: "2" }, ctx)).isError).toBe(true);
    expect((await writeTool.run({ path: "a.txt", content: "y" }, ctx)).isError).toBe(true);
    await readTool.run({ path: "a.txt" }, ctx);
    expect((await editTool.run({ path: "a.txt", old_text: "x = 1", new_text: "x = 2" }, ctx)).isError).toBeFalsy();
    expect(await fs.readFile(path.join(dir, "a.txt"), "utf8")).toBe("x = 2\n");
  });

  it("refuses an edit when the file changed after it was read", async () => {
    const f = path.join(dir, "a.txt");
    await fs.writeFile(f, "x = 1\n");
    await readTool.run({ path: "a.txt" }, ctx);
    await new Promise((r) => setTimeout(r, 15));
    await fs.writeFile(f, "x = 5\n");
    const res = await editTool.run({ path: "a.txt", old_text: "x = 5", new_text: "x = 6" }, ctx);
    expect(res.content).toContain("changed since you read it");
  });

  it("counts lines the way people do: a trailing newline isn't another line", async () => {
    expect((await writeTool.run({ path: "one.txt", content: "just one line\n" }, ctx)).content).toBe("Created one.txt (1 line).");
    expect((await writeTool.run({ path: "two.txt", content: "a\nb" }, ctx)).content).toBe("Created two.txt (2 lines).");
  });

  it("creates new files without a read, with parent folders", async () => {
    const res = await writeTool.run({ path: "src/new.py", content: "print(1)\n" }, ctx);
    expect(res.isError).toBeFalsy();
    expect(await fs.readFile(path.join(dir, "src/new.py"), "utf8")).toBe("print(1)\n");
  });

  it("rejects ambiguous edits and points at the closest text on a miss", async () => {
    await fs.writeFile(path.join(dir, "a.py"), "def f():\n    return 1\n\ndef g():\n    return 1\n");
    await readTool.run({ path: "a.py" }, ctx);
    expect((await editTool.run({ path: "a.py", old_text: "return 1", new_text: "return 2" }, ctx)).content).toContain("appears 2 times");
    const miss = await editTool.run({ path: "a.py", old_text: "def  g():\n  return 1", new_text: "x" }, ctx);
    expect(miss.content).toContain("closest text is around line 4");
  });

  it("asks before writing outside the workspace", async () => {
    const outside = path.join(os.tmpdir(), `athena-outside-${Date.now()}.txt`);
    const res = await writeTool.run({ path: outside, content: "x" }, ctx);
    expect(asked).toHaveLength(1);
    expect(res.isError).toBe(true);
  });
});

describe("the prefix of read, copied into an edit or a rewrite", () => {
  const JS = "let n = 1;\n\nexport function f() {\n  return n;\n}\n";
  const put = async (name: string, text: string) => {
    await fs.writeFile(path.join(dir, name), text);
    await readTool.run({ path: name }, ctx);
  };
  const text = (name: string) => fs.readFile(path.join(dir, name), "utf8");
  const edit = (name: string, old_text: string, new_text: string) => editTool.run({ path: name, old_text, new_text }, ctx);

  it("is left out of edits: the tab alone, or the number too", async () => {
    await put("a.js", JS);
    const r = await edit("a.js", "\tlet n = 1;\n\n\texport function f() {", "\tlet n = 2;\n\n\texport function f() {\n\t  n++;");
    expect(r.content).toContain("left out");
    expect(await text("a.js")).toBe("let n = 2;\n\nexport function f() {\n  n++;\n  return n;\n}\n");
    await edit("a.js", "5\t  return n;\n6\t}", "5\t  return n * 2;\n}"); // the new text with it or without
    expect(await text("a.js")).toBe("let n = 2;\n\nexport function f() {\n  n++;\n  return n * 2;\n}\n");
  });

  it("is left out of rewrites when the file shows it doesn't belong", async () => {
    await put("a.js", JS);
    expect((await writeTool.run({ path: "a.js", content: "\tlet n = 5;\n\n\texport function f() {\n\t  return n;\n\t}\n" }, ctx)).content).toContain("left out");
    expect(await text("a.js")).toBe(JS.replace("1", "5"));
    await writeTool.run({ path: "a.js", content: "1\tlet n = 6;\n2\t\n3\texport function f() {\n4\t  return n;\n5\t}" }, ctx);
    expect(await text("a.js")).toBe(JS.replace("1", "6").trimEnd());
  });

  it("never changes text that is right as it stands", async () => {
    await put("Makefile", "all:\n\tcc a.c\n\tcc b.c\n");
    expect((await edit("Makefile", "\tcc a.c\n\tcc b.c", "\tcc a.c b.c")).content).not.toContain("left out");
    expect(await text("Makefile")).toBe("all:\n\tcc a.c b.c\n");
    await put("t.tsv", "1\tone\n2\ttwo\n");
    await writeTool.run({ path: "t.tsv", content: "1\tone\n2\ttwo\n3\tthree\n" }, ctx);
    expect(await text("t.tsv")).toBe("1\tone\n2\ttwo\n3\tthree\n");
    await writeTool.run({ path: "new.txt", content: "\ta\n\tb\n" }, ctx); // a new file says nothing
    expect(await text("new.txt")).toBe("\ta\n\tb\n");
    await put("other.txt", "alpha\nbeta\n");
    await writeTool.run({ path: "other.txt", content: "1\tx\n2\ty\n" }, ctx); // nothing to do with the old lines
    expect(await text("other.txt")).toBe("1\tx\n2\ty\n");
  });

  it("doesn't turn a miss into a match in the middle of a line, or guess at a mix", async () => {
    await put("a.js", "  x = foo();\n");
    expect((await edit("a.js", "\tfoo();", "\tbar();")).isError).toBe(true);
    // (A whole line that only differs in its indentation is what was meant.)
    await put("c.js", "  foo();\n");
    expect((await edit("c.js", "\tfoo();", "\tbar();")).isError).toBeFalsy();
    expect(await text("c.js")).toBe("  bar();\n");
    await put("b.go", "package a\nfunc f() {\n\tx()\n}\n");
    expect((await edit("b.go", "\tfunc f() {", "func f() {\n\ty()")).isError).toBe(true);
    expect(await text("b.go")).toBe("package a\nfunc f() {\n\tx()\n}\n");
  });
});

describe("a path outside the workspace with nothing there", () => {
  it("is said to be missing without asking, with the file that was probably meant", async () => {
    await fs.mkdir(path.join(dir, "js"));
    await fs.writeFile(path.join(dir, "js", "a.js"), "1");
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "athena-out-"));
    const slip = await readTool.run({ path: path.join(outside, "js", "a.js") }, ctx);
    expect(slip).toMatchObject({ isError: true, content: expect.stringContaining("Did you mean js/a.js, in the workspace?") });
    expect((await readTool.run({ path: path.join(outside, "nope.txt") }, ctx)).content).toMatch(/There is nothing at .*nope\.txt, which is outside the workspace/);
    expect(asked).toEqual([]);
    // What is there is asked about as before, whether or not the workspace has one like it.
    await fs.writeFile(path.join(outside, "real.txt"), "secret");
    expect((await readTool.run({ path: path.join(outside, "real.txt") }, ctx)).content).toContain("declined access");
    expect(asked).toHaveLength(1);
  });
});

describe("the result of a change", () => {
  it("leads with a problem, and doesn't say something passed next to it", async () => {
    await fs.writeFile(path.join(dir, "b.js"), "export const c = 1;\n");
    const fit = await writeTool.run({ path: "a.js", content: 'import { x } from "./b.js";\n' }, ctx);
    expect(fit.content).toBe("Created a.js (1 line), but there is a problem to fix:\nDoesn't fit the other files:\n- a.js imports x from b.js, which exports: c.");
    const syntax = await editTool.run({ path: "a.js", old_text: "{ x }", new_text: "{ c " }, ctx);
    expect(syntax.content).toMatch(/^Edited a\.js, but there is a problem to fix:\nSyntax check FAILED: line 1/);
    const fixed = await editTool.run({ path: "a.js", old_text: "{ c ", new_text: "{ c }" }, ctx);
    expect(fixed.content).toBe("Edited a.js. Syntax check passed.");
  });
});

describe("reading outside the workspace", () => {
  it("asks once per folder, and refuses when declined", async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "athena-outside-"));
    await fs.writeFile(path.join(outside, "a.txt"), "secret\n");
    await fs.writeFile(path.join(outside, "b.txt"), "other\n");
    const declined = await readTool.run({ path: path.join(outside, "a.txt") }, ctx);
    expect(declined.isError).toBe(true);
    expect(declined.content).not.toContain("secret");
    expect((await grepTool.run({ pattern: "secret", path: outside }, ctx)).isError).toBe(true);
    expect((await globTool.run({ pattern: "*.txt", path: outside }, ctx)).isError).toBe(true);
    expect(asked).toHaveLength(3);
    answer = true;
    expect((await readTool.run({ path: path.join(outside, "a.txt") }, ctx)).content).toContain("secret");
    expect((await readTool.run({ path: path.join(outside, "b.txt") }, ctx)).content).toContain("other");
    expect(asked).toHaveLength(4);
  });
});

describe("bash", () => {
  it("runs through a wrapper when one is set", async () => {
    const res = await bashTool.run({ command: "echo hi" }, { ...ctx, wrapShell: (argv) => ["env", "WRAPPED=1", ...argv.slice(0, 2), `echo $WRAPPED; ${argv[2]}`] });
    expect(res.content).toBe("1\nhi");
  });

  it("returns output and exit codes", async () => {
    expect((await bashTool.run({ command: "echo hello" }, ctx)).content).toBe("hello");
    const bad = await bashTool.run({ command: "echo oops >&2; exit 3" }, ctx);
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain("Exit code 3");
  });

  it("asks before deleting, and does nothing when declined", async () => {
    await fs.writeFile(path.join(dir, "keep.txt"), "x");
    const res = await bashTool.run({ command: "rm keep.txt" }, ctx);
    expect(asked[0]?.reason).toContain("deletes files");
    expect(res.isError).toBe(true);
    await expect(fs.stat(path.join(dir, "keep.txt"))).resolves.toBeTruthy();
  });

  it("times out", async () => {
    const res = await bashTool.run({ command: "sleep 5", timeout_ms: 1000 }, ctx);
    expect(res.content).toContain("Timed out");
  });
});

describe("glob / grep", () => {
  it("finds files by pattern and content", async () => {
    await fs.mkdir(path.join(dir, "src"));
    await fs.writeFile(path.join(dir, "src/a.ts"), "export const needle = 1;\n");
    await fs.writeFile(path.join(dir, "b.md"), "nothing here\n");
    expect((await globTool.run({ pattern: "**/*.ts" }, ctx)).content).toBe("src/a.ts");
    expect((await grepTool.run({ pattern: "needle" }, ctx)).content).toBe("src/a.ts");
    expect((await grepTool.run({ pattern: "needle", output: "content" }, ctx)).content).toBe("src/a.ts:1:export const needle = 1;");
    expect((await grepTool.run({ pattern: "absent" }, ctx)).content).toBe("No matches.");
  });
});

describe("validateArgs", () => {
  const schema = {
    type: "object",
    properties: { path: { type: "string" }, limit: { type: "integer" }, all: { type: "boolean" } },
    required: ["path"],
  };
  it("coerces harmless type slips", () => {
    expect(validateArgs(schema, { path: "a", limit: "10", all: "true" }).args).toEqual({ path: "a", limit: 10, all: true });
  });
  it("names missing and wrong arguments", () => {
    const res = validateArgs(schema, { limit: "many" });
    expect(res.error).toContain("limit: should be a integer");
    expect(res.error).toContain("path is required");
  });
});

describe("working_notes", () => {
  it("takes a lone note or id as a list of one, and reaches the conversation's notes", async () => {
    const { workingNotesTool } = await import("../src/tools/working-notes.ts");
    const { ConversationMemory, POLICIES } = await import("../src/memory/memory.ts");
    const args = validateArgs(workingNotesTool.parameters, { add: "main.ts wires the HUD at line 120" });
    expect(args).toEqual({ args: { add: ["main.ts wires the HUD at line 120"] } });
    const memory = new ConversationMemory({ systemPrompt: "s", policy: POLICIES.standard, contextWindow: 32768 });
    memory.beginTurn("x");
    const ctx = { cwd: "/", readFiles: new Map(), allowedRoots: [], memory, ask: async () => true };
    expect((await workingNotesTool.run({ add: ["a"], drop: [] }, ctx)).content).toMatch(/^Kept n1\./);
    const dropped = await workingNotesTool.run(validateArgs(workingNotesTool.parameters, { drop: "n1" }).args as Record<string, unknown>, ctx);
    expect(dropped.content).toMatch(/^Dropped 1\./);
    expect((await workingNotesTool.run({}, ctx)).isError).toBe(true);
  });
});
