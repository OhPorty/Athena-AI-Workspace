// Real language servers. Runs when ATHENA_LSP_DIR points at a folder where
// typescript and pyright are installed (npm install --prefix <dir> typescript pyright);
// otherwise skipped. The pure helpers are always tested.

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { LanguageServers, shutdownLanguageServers } from "../src/lsp/manager.ts";
import { applyEdits, findSymbol, makeCodeTool, makeRenameTool } from "../src/lsp/tools.ts";
import { editTool, readTool, writeTool } from "../src/tools/files.ts";
import type { ToolContext } from "../src/tools/types.ts";

describe("lsp helpers", () => {
  it("find a symbol by text near the given line, never by column", () => {
    const text = "const a = 1;\nfunction total(items) {\n  return items.length;\n}\nconst t = total([]);";
    expect(findSymbol(text, "total")).toEqual({ line: 1, character: 9 });
    expect(findSymbol(text, "total", 5)).toEqual({ line: 4, character: 10 });
    expect(findSymbol(text, "total", 4)).toEqual({ line: 4, character: 10 }); // a line off still works
    expect(findSymbol(text, "tot")).toBeUndefined(); // whole words only
  });

  it("apply edits from the end so positions stay right", () => {
    const text = "let old = 1;\nconsole.log(old + old);\n";
    const r = (l: number, a: number, b: number) => ({ start: { line: l, character: a }, end: { line: l, character: b } });
    expect(applyEdits(text, [{ range: r(0, 4, 7), newText: "fresh" }, { range: r(1, 12, 15), newText: "fresh" }, { range: r(1, 18, 21), newText: "fresh" }])).toBe("let fresh = 1;\nconsole.log(fresh + fresh);\n");
  });
});

const dir = process.env.ATHENA_LSP_DIR;
const have = !!dir && existsSync(path.join(dir, "node_modules/.bin/tsc")) && existsSync(path.join(dir, "node_modules/.bin/pyright-langserver"));

describe.skipIf(!have)("real language servers", () => {
  afterAll(() => shutdownLanguageServers());
  const ctxFor = (cwd: string): ToolContext => ({ cwd, readFiles: new Map(), allowedRoots: [], ask: async () => false, lsp: new LanguageServers(cwd) });

  it("TypeScript: definition, references, hover, outline, symbols, errors after an edit, rename", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "athena-lsp-ts-"));
    writeFileSync(path.join(cwd, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, target: "es2022", module: "nodenext" } }));
    writeFileSync(path.join(cwd, "math.ts"), "export function total(items: number[]): number {\n  return items.reduce((a, b) => a + b, 0);\n}\n\nexport interface Cart {\n  items: number[];\n}\n");
    writeFileSync(path.join(cwd, "main.ts"), 'import { total, type Cart } from "./math.js";\n\nconst cart: Cart = { items: [1, 2, 3] };\nconsole.log(total(cart.items));\n');
    const ctx = ctxFor(cwd);
    const code = makeCodeTool();
    const def = await code.run({ action: "definition", path: "main.ts", symbol: "total", line: 4 }, ctx);
    expect(def.content).toContain("math.ts:1: export function total");
    const refs = await code.run({ action: "references", path: "math.ts", symbol: "total" }, ctx);
    expect(refs.content).toMatch(/3 uses of total in 2 files/);
    const hover = await code.run({ action: "hover", path: "main.ts", symbol: "total", line: 4 }, ctx);
    expect(hover.content).toContain("(items: number[]): number");
    const outline = await code.run({ action: "outline", path: "math.ts" }, ctx);
    expect(outline.content).toMatch(/function total[\s\S]*interface Cart/);
    const syms = await code.run({ action: "symbols", symbol: "Cart" }, ctx);
    expect(syms.content).toContain("interface Cart: math.ts:5");

    await readTool.run({ path: "main.ts" }, ctx);
    const broken = await editTool.run({ path: "main.ts", old_text: "total(cart.items)", new_text: "total(cart.itemz)" }, ctx);
    expect(broken.content).toMatch(/TypeScript\/JavaScript errors in this file now[\s\S]*line 4: Property 'itemz' does not exist/);
    const fixed = await editTool.run({ path: "main.ts", old_text: "cart.itemz", new_text: "cart.items" }, ctx);
    expect(fixed.content).toContain("no errors in this file");

    const renamed = await makeRenameTool().run({ path: "math.ts", symbol: "total", new_name: "sum" }, ctx);
    expect(renamed.content).toMatch(/Renamed total to sum: 3 changes in 2 files/);
    expect(readFileSync(path.join(cwd, "main.ts"), "utf8")).toContain("console.log(sum(cart.items))");
    // The edit tool still works on a renamed file: it was marked as read when changed.
    expect((await editTool.run({ path: "main.ts", old_text: "[1, 2, 3]", new_text: "[4]" }, ctx)).isError).toBeFalsy();
  }, 120_000);

  it("Python: errors after writing a file, and definitions", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "athena-lsp-py-"));
    writeFileSync(path.join(cwd, "pyproject.toml"), "[project]\nname='x'\n");
    writeFileSync(path.join(cwd, "shop.py"), "def price(qty: int) -> float:\n    return qty * 2.5\n");
    const ctx = ctxFor(cwd);
    const w = await writeTool.run({ path: "app.py", content: "from shop import price\n\nprint(price('three'))\nprint(undefined_name)\n" }, ctx);
    expect(w.content).toMatch(/Python errors in this file now[\s\S]*line 3:[\s\S]*line 4: "undefined_name" is not defined/);
    const def = await makeCodeTool().run({ action: "definition", path: "app.py", symbol: "price", line: 3 }, ctx);
    expect(def.content).toContain("shop.py:1: def price(qty: int) -> float:");
  }, 120_000);

  it("a missing server is offered once, and declining leaves the tools saying so plainly", async () => {
    const cwd = mkdtempSync(path.join(os.tmpdir(), "athena-lsp-rs-"));
    writeFileSync(path.join(cwd, "main.rs"), "fn main() {}\n");
    const asks: string[] = [];
    const ctx = { ...ctxFor(cwd), ask: async (q: { summary: string }) => (asks.push(q.summary), false) };
    // Whatever is installed here, this server is missing.
    ctx.lsp!.specs.find((s) => s.id === "rust")!.commands = [["/nonexistent/rust-analyzer"]];
    const r = await makeCodeTool().run({ action: "outline", path: "main.rs" }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/Rust/);
    await makeCodeTool().run({ action: "outline", path: "main.rs" }, ctx);
    expect(asks.length).toBeLessThanOrEqual(1);
  }, 60_000);
});

describe("servers that keep checking after a save (like rust-analyzer's cargo check)", () => {
  it("wait for the check to finish and report its errors, not the quick ones before it", async () => {
    const { LspClient } = await import("../src/lsp/client.ts");
    const cwd = mkdtempSync(path.join(os.tmpdir(), "athena-lsp-fake-"));
    const file = path.join(cwd, "main.rs");
    writeFileSync(file, "fn main() {}\n");
    const c = new LspClient("fake", [process.execPath, path.join(import.meta.dirname, "fixtures/fake-lsp.mjs")], cwd, () => "rust");
    await c.initialize();
    const since = Date.now();
    c.sync(file);
    c.saved(file);
    const d = await c.diagnosticsAfter(file, since, 10_000, 600);
    expect(d?.map((x) => x.message)).toEqual(["mismatched types: expected `u32`, found `&str`", "borrow of moved value: `cart`"]);
    await c.shutdown();
  }, 20_000);
});

const cargoBin = path.join(os.homedir(), ".cargo", "bin");
const haveRust = existsSync(path.join(cargoBin, "rust-analyzer")) && existsSync(path.join(cargoBin, "cargo"));

describe.skipIf(!haveRust)("rust-analyzer", () => {
  afterAll(() => shutdownLanguageServers());

  it("navigates a cargo project, reports cargo check's borrow errors after an edit, and renames", async () => {
    const { extendPath } = await import("../src/env.ts");
    extendPath();
    const cwd = mkdtempSync(path.join(os.tmpdir(), "athena-lsp-rs-real-"));
    const { mkdirSync } = await import("node:fs");
    mkdirSync(path.join(cwd, "src"));
    writeFileSync(path.join(cwd, "Cargo.toml"), '[package]\nname = "shop"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\n');
    writeFileSync(path.join(cwd, "src/cart.rs"), "pub struct Cart {\n    pub items: Vec<u32>,\n}\n\npub fn total(cart: &Cart) -> u32 {\n    cart.items.iter().sum()\n}\n");
    writeFileSync(path.join(cwd, "src/main.rs"), "mod cart;\nuse cart::{total, Cart};\n\nfn main() {\n    let c = Cart { items: vec![1, 2, 3] };\n    println!(\"{}\", total(&c));\n}\n");
    const ctx: ToolContext = { cwd, readFiles: new Map(), allowedRoots: [], ask: async () => false, lsp: new LanguageServers(cwd) };
    const code = makeCodeTool();
    const def = await code.run({ action: "definition", path: "src/main.rs", symbol: "total", line: 6 }, ctx);
    expect(def.content).toContain("src/cart.rs:5: pub fn total(cart: &Cart) -> u32 {");
    const hover = await code.run({ action: "hover", path: "src/main.rs", symbol: "total", line: 6 }, ctx);
    expect(hover.content).toContain("pub fn total(cart: &Cart) -> u32");
    const refs = await code.run({ action: "references", path: "src/cart.rs", symbol: "total" }, ctx);
    expect(refs.content).toMatch(/uses of total in 2 files/);
    const outline = await code.run({ action: "outline", path: "src/cart.rs" }, ctx);
    expect(outline.content).toMatch(/struct Cart[\s\S]*function total/);

    await readTool.run({ path: "src/main.rs" }, ctx);
    const broken = await editTool.run({ path: "src/main.rs", old_text: '    println!("{}", total(&c));', new_text: '    let moved = c;\n    println!("{} {}", total(&c), moved.items.len());' }, ctx);
    expect(broken.content).toMatch(/Rust errors in this file now[\s\S]*borrow of moved value: `c`/);
    const fixed = await editTool.run({ path: "src/main.rs", old_text: "    let moved = c;\n", new_text: "    let moved = &c;\n" }, ctx);
    expect(fixed.content).toContain("no errors in this file");

    const renamed = await makeRenameTool().run({ path: "src/cart.rs", symbol: "total", new_name: "sum_items" }, ctx);
    expect(renamed.content).toMatch(/Renamed total to sum_items: \d+ changes in 2 files/);
    expect(readFileSync(path.join(cwd, "src/main.rs"), "utf8")).toContain("sum_items(&c)");
  }, 240_000);
});
