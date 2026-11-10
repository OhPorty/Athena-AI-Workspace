import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { describeSkills, expandCommand, loadCommands, loadSkills, makeSkillTool, parseFrontMatter } from "../src/extensions/skills.ts";
import type { ToolContext } from "../src/tools/types.ts";

async function tree(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "athena-skills-"));
  for (const [rel, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), text);
  }
  return root;
}

describe("skills", () => {
  it("loads project and user skills, the project's winning a name clash", async () => {
    const root = await tree({
      "ws/.athena/skills/pdf/SKILL.md": "---\nname: pdf\ndescription: Make PDFs (project version)\n---\nUse reportlab.",
      "user/skills/pdf/SKILL.md": "---\nname: pdf\ndescription: user version\n---\nx",
      "user/skills/slides/SKILL.md": "# Slides\nBuild decks with python-pptx.",
      "user/skills/slides/template.pptx": "binary",
    });
    const skills = await loadSkills(path.join(root, "ws"), path.join(root, "user"));
    expect(skills.map((s) => [s.name, s.description, s.scope])).toEqual([
      ["pdf", "Make PDFs (project version)", "project"],
      ["slides", "Build decks with python-pptx.", "user"],
    ]);
    expect(describeSkills(skills)).toContain("- slides: Build decks with python-pptx.");

    const ctx: ToolContext = { cwd: root, readFiles: new Map(), allowedRoots: [], ask: async () => false };
    const res = await makeSkillTool(skills).run({ name: "slides" }, ctx);
    expect(res.content).toContain("Build decks with python-pptx.");
    expect(res.content).toContain("template.pptx");
    expect(ctx.allowedRoots).toContain(path.join(root, "user/skills/slides"));
    expect((await makeSkillTool(skills).run({ name: "nope" }, ctx)).isError).toBe(true);
  });

  it("parses front matter", () => {
    expect(parseFrontMatter('---\nname: "a b"\ndescription: c: d\n---\nbody')).toEqual({ meta: { name: "a b", description: "c: d" }, body: "body" });
    expect(parseFrontMatter("no front matter")).toEqual({ meta: {}, body: "no front matter" });
  });
});

describe("slash commands", () => {
  it("loads commands and fills in arguments", async () => {
    const root = await tree({
      "ws/.athena/commands/review.md": "---\ndescription: Review a file\n---\nReview $1 for bugs. Focus: $ARGUMENTS",
      "user/commands/standup.md": "Summarize what changed today.",
    });
    const cmds = await loadCommands(path.join(root, "ws"), path.join(root, "user"));
    expect(cmds.map((c) => [c.name, c.description])).toEqual([
      ["review", "Review a file"],
      ["standup", "Summarize what changed today."],
    ]);
    expect(expandCommand(cmds[0]!, "app.ts security")).toBe("Review app.ts for bugs. Focus: app.ts security");
    expect(expandCommand(cmds[1]!, "only the server")).toBe("Summarize what changed today.\n\nonly the server");
  });
});
