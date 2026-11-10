import { mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { makePageTool, pageName } from "../src/pages/tool.ts";

const ws = () => mkdtempSync(path.join(os.tmpdir(), "athena-pages-"));
const ctx = {} as never;

describe("pages", () => {
  it("lay out each kind from its fields, forgivingly", async () => {
    const w = ws();
    const tool = makePageTool({ workspace: w, large: false });
    const r = await tool.run(
      {
        title: "Review of parser.ts",
        kind: "review",
        content: JSON.stringify({ summary: "Mostly fine.", findings: [{ severity: "nit", title: "Long line" }, { severity: "critical", title: "Off-by-one in **loop**", file: "src/parser.ts", line: 42, fix: "Use `<=`." }], good: ["Clear names"] }),
      },
      ctx,
    );
    expect(r.page).toEqual({ path: "pages/review-of-parser-ts.html", title: "Review of parser.ts" });
    const html = readFileSync(path.join(w, r.page!.path), "utf8");
    expect(html.indexOf("Off-by-one")).toBeLessThan(html.indexOf("Long line")); // high before low
    expect(html).toContain("<strong>loop</strong>");
    expect(html).toContain("src/parser.ts:42");
    expect(html).toContain("1 high");
    expect(html).toContain("window.Athena");

    for (const [kind, content] of [
      ["comparison", { recommendation: "Pick SQLite", options: [{ name: "SQLite", pros: ["simple"] }, { name: "Postgres", cons: ["heavier"] }], criteria: [{ name: "Setup", values: { SQLite: "none", Postgres: "server" } }] }],
      ["explainer", { sections: [{ heading: "How it works", body: "It **reads** files." }], terms: [{ term: "LCM", meaning: "memory" }] }],
      ["report", { done: ["Added login"], changes: [{ file: "auth.ts", what: "new" }], checks: [{ name: "tests", result: "passed" }, { name: "lint", status: "failed" }] }],
    ] as const) {
      const p = await tool.run({ title: `A ${kind}`, kind, content }, ctx);
      const h = readFileSync(path.join(w, p.page!.path), "utf8");
      expect(h).toContain(`<title>A ${kind}</title>`);
      if (kind === "comparison") expect(h).toContain('<table class="sortable">');
      if (kind === "report") expect(h).toMatch(/class="pass"[\s\S]*class="fail"/);
    }
  });

  it("larger models may write their own HTML; small ones only get the templates", async () => {
    const w = ws();
    expect(Object.keys(makePageTool({ workspace: w, large: false }).parameters.properties!)).not.toContain("html");
    const big = makePageTool({ workspace: w, large: true });
    const r = await big.run({ title: "Sales", kind: "report", html: "<html><head><style>.x{color:red}</style></head><body><div id=c></div><script>Athena.chart('#c',{type:'bar',labels:['a'],series:[{name:'s',values:[1]}]})</script></body></html>", name: "Q3 sales.HTML" }, ctx);
    expect(r.page!.path).toBe("pages/q3-sales.html");
    const h = readFileSync(path.join(w, r.page!.path), "utf8");
    expect(h).toContain("Athena.chart('#c'");
    expect(h).toContain(".x{color:red}");
    expect(h.match(/<body>/g)).toHaveLength(1);
    expect(pageName("../../etc/passwd")).toBe("etc-passwd");
  });
});
