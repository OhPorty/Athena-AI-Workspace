import { describe, expect, it } from "vitest";
import { quoteInText, runResearch, type ResearchDeps, type ResearchRun } from "../src/research/pipeline.ts";
import { reportHtml, reportSummary } from "../src/research/report.ts";

const PAGES: Record<string, string> = {
  "https://a.org/tower": "The Example Tower opened in 1931. It is 381 metres tall including its antenna. Visitors arrive daily.",
  "https://b.com/facts": "Facts: the Example Tower is 381 metres tall. Construction took 410 days.",
};

function newRun(): ResearchRun {
  return { id: "r1", question: "How tall is the Example Tower?", depth: "quick", status: "queued", stage: "queued", detail: "", events: [], plan: [], sources: [], claims: [], disputes: [], gaps: [], suggestions: [], report: "", createdAt: Date.now() };
}

/** Bag-of-words vectors: enough for "similar sentences score high". */
const VOCAB = ["tower", "381", "metres", "tall", "opened", "1931", "construction", "410", "days", "how", "example"];
const embed = async (texts: string[]) =>
  texts.map((t) => {
    const v = VOCAB.map((w) => (t.toLowerCase().includes(w) ? 1 : 0));
    const len = Math.hypot(...v) || 1;
    return v.map((x) => x / len);
  });

function fakeDeps(): ResearchDeps {
  return {
    progress: () => {},
    embed,
    async search() {
      return [
        { url: "https://a.org/tower", title: "Example Tower history" },
        { url: "https://b.com/facts?utm_source=x", title: "Tower facts" },
      ];
    },
    async fetchText(url) {
      return { text: PAGES[url.replace(/\?.*$/, "")] ?? "", partly: false };
    },
    async complete(prompt) {
      if (prompt.startsWith("You are planning")) return "example tower height\nexample tower history";
      if (prompt.startsWith("Question:") && prompt.includes("CLAIM:")) {
        if (prompt.includes("opened in 1931")) return "CLAIM: The Example Tower is 381 metres tall.\nQUOTE: It is 381 metres tall including its antenna.\nCLAIM: The tower opened in 1931.\nQUOTE: The Example Tower opened in 1931.\nCLAIM: It has 99 floors.\nQUOTE: The tower has 99 floors.";
        return "CLAIM: The Example Tower is 381 metres tall.\nQUOTE: the Example Tower is 381 metres tall.";
      }
      if (prompt.startsWith("A quote")) return "yes";
      if (prompt.startsWith("Statement A")) return "same";
      if (prompt.includes("NOT answer")) return "Who designed it";
      if (prompt.includes("Checked claims, each with its id")) {
        return "The Example Tower is 381 metres tall [C1, C4]. It opened in 1931 [C2]. It is the best tower in the world. It is 500 metres wide [C1].";
      }
      if (prompt.includes("follow-up questions")) return "Who designed the Example Tower?\nHow many visitors does it get?";
      return "";
    },
  };
}

describe("research", () => {
  it("only quotes that are really on the page count", () => {
    expect(quoteInText("It is 381 metres tall", "Ok. It is 381 metres tall including its antenna.")).toBe(true);
    expect(quoteInText("The tower has 99 floors", "It is 381 metres tall.")).toBe(false);
    expect(quoteInText("tall", "tall")).toBe(false);
  });

  it("checks claims, corroborates across sites, and keeps only cited, faithful sentences", async () => {
    const run = await runResearch(newRun(), fakeDeps());
    expect(run.status).toBe("done");
    expect(run.sources.map((s) => s.domain)).toEqual(["a.org", "b.com"]);
    const floors = run.claims.find((c) => c.text.includes("99 floors"))!;
    expect(floors.quoteFound).toBe(false);
    expect(floors.supported).toBe(false);
    const height = run.claims.filter((c) => c.text.includes("381"));
    expect(height.every((c) => c.verdict === "corroborated")).toBe(true);
    expect(run.report).toContain("The Example Tower is 381 metres tall. [\\[1\\]](https://a.org/tower)[\\[2\\]](https://b.com/facts?utm_source=x)");
    expect(run.report).toContain("It opened in 1931. *(single source)*");
    expect(run.report).not.toContain("best tower");
    expect(run.report).not.toContain("500 metres");
    expect(run.report).toContain("## Not established");
    expect(run.report).toContain("2 sentence(s) were removed");
    expect(run.report).toContain("it does not prove any of it is true");
    expect(run.suggestions).toEqual(["Who designed the Example Tower?", "How many visitors does it get?"]);
    const html = reportHtml(run);
    expect(html).toContain("<title>How tall is the Example Tower?</title>");
    expect(html).toContain('<a href="https://a.org/tower"');
    expect(html).not.toContain("<script");
    expect(reportSummary(run)).toBe("The Example Tower is 381 metres tall. It opened in 1931. *(single source)*");
  });

  it("follow-ups start from what earlier research established", async () => {
    const first = await runResearch(newRun(), fakeDeps());
    const deps = fakeDeps();
    const prompts: string[] = [];
    const complete = deps.complete;
    deps.complete = async (p, o) => (prompts.push(p), complete(p, o));
    const follow = { ...newRun(), id: "r2", question: "When did it open?", rootId: "r1", parentId: "r1" };
    const run = await runResearch(follow, deps, [first]);
    expect(run.status).toBe("done");
    expect(prompts[0]).toContain("A follow-up question was then asked: When did it open?");
    expect(run.claims.some((c) => c.inherited)).toBe(true);
  });

  it("stops cleanly when cancelled", async () => {
    const ctl = new AbortController();
    const deps = { ...fakeDeps(), signal: ctl.signal };
    ctl.abort();
    const run = await runResearch(newRun(), deps);
    expect(run.status).toBe("cancelled");
  });
});

describe("second opinions", () => {
  it("low word overlap between claim and quote is flagged", async () => {
    const { quoteOverlap } = await import("../src/research/pipeline.ts");
    expect(quoteOverlap("The James Webb Space Telescope was launched on 25 Jul 2022.", "- 25 Jul 2022 Updated with actual JWST orbit information.", "JWST Orbit - JWST User Documentation")).toBeLessThan(0.5);
    expect(quoteOverlap("The James Webb Space Telescope orbits around the Sun-Earth L2 Lagrange point.", "JWST orbits around the Sun-Earth L2 Lagrange point, located about 1.5 million km from Earth.", "JWST Orbit")).toBeGreaterThanOrEqual(0.5);
  });
});
