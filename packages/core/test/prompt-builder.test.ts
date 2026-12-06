import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_SKILLS, loadSkills, makeSkillTool } from "../src/extensions/skills.ts";
import type { ToolContext } from "../src/tools/types.ts";

const SCRIPT = path.join(BUILTIN_SKILLS, "prompt-builder", "scripts", "make-html.mjs");

describe("the prompt-builder skill", () => {
  it("is offered to small models too, unlike Athena's other skills", async () => {
    const small = await loadSkills("/nonexistent", "/nonexistent", { builtin: true, smallModel: true });
    expect(small.map((s) => s.name)).toEqual(["prompt-builder"]);
    const ctx: ToolContext = { cwd: "/", readFiles: new Map(), allowedRoots: [], ask: async () => false };
    const tool = makeSkillTool(small);
    const loaded = (await tool.run({ name: "prompt-builder" }, ctx)).content;
    expect(loaded).toContain("reference/layout.md");
    expect(loaded).toContain("scripts/make-html.mjs");
    expect((await tool.run({ name: "prompt-builder", file: "reference/layout.md" }, ctx)).content).toContain("<steps>");
  });

  it("turns a prompt into a page that holds it exactly, and leaves only the page", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-prompt-"));
    const prompt = '<steps>\n1. Never print </script> or <b>HTML</b>.\n2. Use {{input}}; cost is $& here.\n</steps>';
    await fs.mkdir(path.join(dir, "prompts"));
    await fs.writeFile(path.join(dir, "prompts", "demo.md"), `---\ntitle: Demo <prompt>\ntarget: Qwen4-35B\nsummary: A test.\n---\n${prompt}\n`);
    execFileSync("node", [SCRIPT, "prompts/demo.md"], { cwd: dir });
    expect(await fs.readdir(path.join(dir, "prompts"))).toEqual(["demo.html"]);
    const html = await fs.readFile(path.join(dir, "prompts", "demo.html"), "utf8");
    expect(html).toContain("<title>Demo &lt;prompt&gt;</title>");
    expect(html).toContain("For: Qwen4-35B");
    // Only "</script" is changed inside the block (the page turns it back); everything else is as written.
    const block = html.match(/<script type="text\/plain" id="prompt">\n([\s\S]*?)\n<\/script>/)![1]!;
    expect(block.replace(/<\\\/script/g, "</script")).toBe(prompt);
  });
});
