import { execFileSync } from "node:child_process";
import { promises as fs, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findSkills, importSkills, parseSkillSource } from "../src/extensions/skill-import.ts";
import { loadSkills } from "../src/extensions/skills.ts";

// A repository as GitHub's tarball has it: everything under one top folder.
async function repoTarball(files: Record<string, string>, executable: string[] = []): Promise<Buffer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-repo-"));
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(dir, "o-r-abc123", rel);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text, { mode: executable.includes(rel) ? 0o755 : 0o644 });
  }
  execFileSync("tar", ["czf", path.join(dir, "repo.tgz"), "-C", dir, "o-r-abc123"]);
  return readFileSync(path.join(dir, "repo.tgz"));
}

const REPO = {
  "README.md": "# A collection",
  "skills/pdf/SKILL.md": "---\nname: pdf\ndescription: >\n  Work with PDFs.\nlicense: MIT\n---\nSee FORMS.md and run scripts/fill.py.",
  "skills/pdf/FORMS.md": "forms",
  "skills/pdf/scripts/fill.py": "print(1)",
  "skills/pdf/fonts/a.ttf": "\u0000\u0001binary",
  "skills/pdf/examples/demo/SKILL.md": "---\nname: demo\n---\nan example inside a skill, not a skill",
  "skills/helper/skill.md": "---\nname: helper\ndescription: helps\n---\nSee ../pdf/FORMS.md",
  ".cursor/skills/pdf/SKILL.md": "---\nname: pdf\ndescription: a copy for another program\n---\nx",
};

let tarball: Buffer;
let userDir: string;
beforeEach(async () => {
  process.env.GH_TOKEN = "test"; // no `gh auth token` call
  tarball = await repoTarball(REPO, ["skills/pdf/scripts/fill.py"]);
  userDir = await fs.mkdtemp(path.join(os.tmpdir(), "athena-user-"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/repos/o/r")) return Response.json({ default_branch: "main", full_name: "o/r", html_url: "https://github.com/o/r" });
      if (url.includes("/repos/o/r/tarball/main")) return new Response(new Blob([new Uint8Array(tarball)]).stream());
      return new Response("{}", { status: 404 });
    }),
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.GH_TOKEN;
});

describe("importing skills from GitHub", () => {
  it("reads the ways people point at a repository or a folder in one", () => {
    expect(parseSkillSource("o/r")).toEqual({ owner: "o", repo: "r", ref: undefined, path: "" });
    expect(parseSkillSource("o/r/skills/pdf")).toEqual({ owner: "o", repo: "r", path: "skills/pdf" });
    expect(parseSkillSource("https://github.com/o/r/tree/dev/skills/pdf")).toEqual({ owner: "o", repo: "r", ref: "dev", path: "skills/pdf" });
    expect(parseSkillSource("https://github.com/o/r/blob/main/skills/pdf/SKILL.md")).toEqual({ owner: "o", repo: "r", ref: "main", path: "skills/pdf" });
    expect(parseSkillSource("not a repo")).toBeUndefined();
  });

  it("finds the skills, not copies in hidden folders or examples inside a skill", async () => {
    const found = await findSkills("o/r", { userDir });
    expect(found.skills.map((s) => [s.name, s.path, s.description])).toEqual([
      ["helper", "skills/helper", "helps"],
      ["pdf", "skills/pdf", "Work with PDFs."],
    ]);
  });

  it("installs a skill with all its files, and updates it from the same place", async () => {
    const r = await importSkills("https://github.com/o/r/tree/main/skills/pdf", { userDir });
    expect(r.imported).toEqual([{ name: "pdf", files: 5, updated: false }]);
    const dir = path.join(userDir, "skills", "pdf");
    expect(await fs.readFile(path.join(dir, "FORMS.md"), "utf8")).toBe("forms");
    expect((await fs.readFile(path.join(dir, "fonts/a.ttf"))).subarray(0, 2)).toEqual(Buffer.from([0, 1]));
    expect((await fs.stat(path.join(dir, "scripts/fill.py"))).mode & 0o111).not.toBe(0);
    const [skill] = await loadSkills("/nonexistent", userDir);
    expect(skill).toMatchObject({ name: "pdf", source: { owner: "o", repo: "r", ref: "main", path: "skills/pdf" } });

    expect((await importSkills("o/r", { userDir, names: ["pdf", "helper"] })).imported).toEqual([
      { name: "helper", files: 1, updated: false },
      { name: "pdf", files: 5, updated: true },
    ]);
    // skill.md in lower case is installed as SKILL.md, so it loads.
    expect((await loadSkills("/nonexistent", userDir)).map((s) => s.name)).toEqual(["helper", "pdf"]);
  });

  it("keeps a skill of the same name that came from elsewhere, unless asked to replace it", async () => {
    await fs.mkdir(path.join(userDir, "skills", "pdf"), { recursive: true });
    await fs.writeFile(path.join(userDir, "skills", "pdf", "SKILL.md"), "---\nname: pdf\ndescription: mine\n---\nmine");
    expect((await findSkills("o/r", { userDir })).skills.find((s) => s.name === "pdf")?.installed).toBe("other");
    const r = await importSkills("o/r/skills/pdf", { userDir });
    expect(r.imported).toEqual([]);
    expect(r.skipped[0]?.name).toBe("pdf");
    expect(await fs.readFile(path.join(userDir, "skills", "pdf", "SKILL.md"), "utf8")).toContain("mine");
    expect((await importSkills("o/r/skills/pdf", { userDir, replace: true })).imported[0]?.name).toBe("pdf");
  });

  it("says plainly when there's nothing to import", async () => {
    await expect(importSkills("o/r/README.md", { userDir })).rejects.toThrow(/No skills in o\/r/);
    await expect(importSkills("o/missing", { userDir })).rejects.toThrow(/no repository o\/missing/);
  });
});
