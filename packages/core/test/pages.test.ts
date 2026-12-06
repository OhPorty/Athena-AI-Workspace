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

describe("answers that become pages", () => {
  it("picks the kind from the request, and only long, structured answers", async () => {
    const { requestedKind, worthAPage } = await import("../src/pages/auto.ts");
    expect(requestedKind("Review cart.py for bugs and problems.")).toBe("review");
    expect(requestedKind("Should I use SQLite vs Postgres?")).toBe("comparison");
    expect(requestedKind("Explain how the memory works")).toBe("explainer");
    expect(requestedKind("Summarize what you did today")).toBe("report");
    expect(requestedKind("Add a farewell function")).toBeUndefined();
    // The person reviewing something isn't a request for a review.
    expect(requestedKind("Write an HTML file with the changes, then present that HTML file for me for review.")).toBeUndefined();
    expect(requestedKind("Draft the email so I can review it before sending")).toBeUndefined();
    expect(requestedKind("Write the plan, then review it for gaps")).toBe("review");
    expect(worthAPage("short")).toBe(false);
    expect(worthAPage(`Findings:\n${"- an item that is long enough to count here\n".repeat(20)}`)).toBe(true);
  });

  it("turn a long review answered in chat into a review page, recorded in the conversation", async () => {
    const { createAgent } = await import("../src/session.ts");
    const dir = ws();
    const answer = `I found several problems in cart.py:\n\n${["1. **Line 3** skips the last item: use range(len(items)).", "2. **Line 2** shadows the built-in sum.", "3. **Line 12** hard-codes a password."].join("\n")}\n\n${"More detail about why these matter. ".repeat(20)}`;
    const provider = {
      id: "fake",
      async *chat(req: { messages: { content: string }[] }) {
        const last = req.messages.at(-1)!.content;
        if (last.includes("Put the answer's content into this JSON shape")) {
          yield { type: "text" as const, text: '{"summary":"Three problems.","findings":[{"severity":"high","title":"Skips the last item","file":"cart.py","line":"3","fix":"range(len(items))"},{"severity":"high","title":"Hard-coded password","file":"cart.py","line":"12"},{"severity":"low","title":"Shadows sum","file":"cart.py","line":"2"}]}' };
        } else yield { type: "text" as const, text: answer };
        yield { type: "done" as const, stopReason: "end" as const };
      },
      async listModels() {
        return [];
      },
    };
    const s = await createAgent({ model: "ollama:mid-12b", provider, cwd: dir, ask: async () => true, snapshots: false, dbPath: path.join(dir, "a.db"), config: { providers: { ollama: { type: "ollama" as const } } } });
    const pages: unknown[] = [];
    for await (const e of s.agent.run("Review cart.py for bugs and problems.")) if (e.type === "page") pages.push(e);
    expect(pages).toEqual([{ type: "page", path: "pages/review-cart-py-for-bugs-and-problems.html", title: "Review cart.py for bugs and problems", fromAnswer: true }]);
    const html = readFileSync(path.join(dir, "pages/review-cart-py-for-bugs-and-problems.html"), "utf8");
    expect(html).toContain("2 high");
    expect(s.agent.messages.some((m) => m.role === "tool" && m.content.startsWith("Made the page pages/review-cart-py"))).toBe(true);
    const off = await createAgent({ model: "ollama:mid-12b", provider, cwd: dir, ask: async () => true, snapshots: false, autoPages: false, dbPath: path.join(dir, "b.db"), config: { providers: { ollama: { type: "ollama" as const } } } });
    for await (const e of off.agent.run("Review cart.py")) expect(e.type).not.toBe("page");
  });
});
