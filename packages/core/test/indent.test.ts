import { describe, expect, it } from "vitest";
import { INDENT_NOTE, meantEdit, PREFIX_NOTE } from "../src/tools/prefix.ts";

const FILE = "function f() {\n    if (a) {\n        const r = 1;\n        go(r);\n    }\n}\n";
const apply = (file: string, o: string, n: string) => {
  const m = meantEdit(file, o, n);
  return { note: m.note, text: file.includes(m.oldText) ? file.replace(m.oldText, () => m.newText) : undefined };
};

describe("an edit that differs only in how far lines are indented", () => {
  it("is made, with the file's indentation", () => {
    expect(apply(FILE, "\tconst r = 1;", "\tconst r = 2;")).toEqual({ note: INDENT_NOTE, text: FILE.replace("r = 1", "r = 2") });
    const two = apply(FILE, "\tif (a) {\n\t\tconst r = 1;", "\tif (b) {\n\t\tconst r = 2;\n\t\tmore();");
    expect(two.text).toBe(FILE.replace("if (a)", "if (b)").replace("const r = 1;", "const r = 2;\n        more();"));
    expect(apply(FILE, "const r = 1;\ngo(r);\n", "go(1);\n").text).toBe(FILE.replace("        const r = 1;\n        go(r);\n", "        go(1);\n"));
    expect(apply("a:\n\tb: 1\n", "    b: 1", "    b: 2").text).toBe("a:\n\tb: 2\n");
  });
  it("isn't guessed at: two places, an unclear mapping, deeper lines in another style, other text", () => {
    expect(apply("  x();\n    x();\n", "\tx();", "\ty();").text).toBeUndefined();
    expect(apply("  a();\n    b();\n", "\ta();\n\tb();", "\tc();").text).toBeUndefined();
    expect(apply(FILE, "\tconst r = 1;", "\tif (q)\n\t\tconst r = 1;").text).toBeUndefined();
    expect(apply(FILE, "\tconst r = 3;", "\tconst r = 4;").text).toBeUndefined();
  });
  it("what is in the file as given is left as it is, and copied line numbers still are what they were", () => {
    expect(meantEdit(FILE, "const r = 1;", "x")).toEqual({ oldText: "const r = 1;", newText: "x", note: "" });
    expect(meantEdit(FILE, "3\t        const r = 1;", "3\t        const r = 2;").note).toBe(PREFIX_NOTE);
  });
});
