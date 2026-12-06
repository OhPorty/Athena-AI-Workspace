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
    expect(ctx.allowedRoots).toContain(path.join(root, "user/skills")); // the skill and its siblings
    expect((await makeSkillTool(skills).run({ name: "nope" }, ctx)).isError).toBe(true);
  });

  it("lists a skill's files and reads them by the paths its instructions use", async () => {
    const root = await tree({
      "user/skills/pdf/SKILL.md": "---\nname: pdf\ndescription: >\n  Fill PDF forms\n  and merge files.\nlicense: Complete terms in LICENSE.txt\nmetadata:\n  origin: test\n---\nTo fill a form, follow FORMS.md. Run `python scripts/fill.py`.",
      "user/skills/pdf/FORMS.md": "# Forms\nUse fill.py with a JSON map.",
      "user/skills/pdf/scripts/fill.py": "print('fill')",
      "user/skills/pdf/reference/deep/api.md": "API notes",
      "user/skills/pdf/.athena-source.json": JSON.stringify({ url: "https://github.com/o/r", owner: "o", repo: "r", ref: "main", path: "skills/pdf", importedAt: 1 }),
      "user/skills/helpers/SKILL.md": "---\nname: helpers\ndescription: shared\n---\nSee ../pdf/FORMS.md",
      "user/secret.txt": "not a skill",
    });
    const skills = await loadSkills(path.join(root, "ws"), path.join(root, "user"));
    const pdf = skills.find((s) => s.name === "pdf")!;
    expect(pdf.description).toBe("Fill PDF forms and merge files.");
    expect(pdf.source?.repo).toBe("r");
    const tool = makeSkillTool(skills);
    const ctx: ToolContext = { cwd: root, readFiles: new Map(), allowedRoots: [], ask: async () => false };
    const loaded = (await tool.run({ name: "pdf" }, ctx)).content;
    expect(loaded).toContain("- FORMS.md");
    expect(loaded).toContain("- reference/deep/api.md");
    expect(loaded).toContain(path.join(root, "user/skills/pdf/scripts/fill.py"));
    expect(loaded).not.toContain(".athena-source.json");
    expect((await tool.run({ name: "pdf", file: "FORMS.md" }, ctx)).content).toContain("Use fill.py");
    expect((await tool.run({ name: "pdf", file: "./reference/deep/api.md" }, ctx)).content).toBe("API notes");
    // A sibling skill's file, as collections refer to them; nothing outside the skills folder.
    expect((await tool.run({ name: "helpers", file: "../pdf/FORMS.md" }, ctx)).content).toContain("# Forms");
    expect((await tool.run({ name: "pdf", file: "../../secret.txt" }, ctx)).isError).toBe(true);
    expect((await tool.run({ name: "pdf", file: "api.md" }, ctx)).content).toContain("reference/deep/api.md");
    // Collections name skills with their plugin in front.
    expect((await tool.run({ name: "superpowers:pdf" }, ctx)).content).toContain("# Skill: pdf");
  });

  it("parses front matter", () => {
    expect(parseFrontMatter('---\nname: x\ndescription: |\n  line one\n  line two\nallowed-tools:\n  - read\n  - bash\n---\nbody').meta).toEqual({ name: "x", description: "line one\nline two", "allowed-tools": "read, bash" });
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
