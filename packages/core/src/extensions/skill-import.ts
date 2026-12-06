// Skills from GitHub: a repository, or a folder in one, is downloaded once (one tarball) and every skill in it is
// found, a folder with a SKILL.md. Each chosen skill is copied whole into the person's skills folder, with its
// references, scripts (still runnable) and binary files such as fonts and templates, and a note of where it came
// from, so importing from the same place again updates it.
//
// Collections keep their skills in skills/<name>/ and often carry copies for other programs in hidden folders
// (.cursor, .agents); those copies are skipped, as is a skill inside another skill's folder. Skills of one
// collection refer to each other (../other/reference.md), so they land side by side, as they were.

import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { CONFIG_DIR } from "../config.ts";
import { githubApi, githubToken, parseRepo, untar } from "../tools/github.ts";
import { parseFrontMatter, SOURCE_FILE, type SkillSource } from "./skills.ts";

const NAME = /^[\w.-]+$/;
const MAX_DOWNLOAD = 150_000_000;

export interface FoundSkill {
  name: string;
  /** Its folder in the repository. */
  path: string;
  description: string;
  files: number;
  bytes: number;
  /** A skill of that name is already installed: from this same place (importing updates it), or not. */
  installed?: "same" | "other";
}

interface Fetched {
  owner: string;
  repo: string;
  ref: string;
  url: string;
  skills: (FoundSkill & { files_: Map<string, { data: Buffer; mode: number }> })[];
}

/** "owner/repo", "owner/repo/some/folder", "owner/repo@ref" or a github.com address (…/tree/<ref>/<folder>, …/blob/<ref>/…/SKILL.md). */
export function parseSkillSource(input: string): { owner: string; repo: string; ref?: string; path: string } | undefined {
  const s = input.trim();
  const r = parseRepo(s);
  if (r) return { owner: r.owner, repo: r.name, ref: r.ref, path: cleanPath(r.path ?? "") };
  const deep = s.replace(/^(?:https?:\/\/)?(?:www\.)?github\.com\//i, "").match(/^([\w.-]+)\/([\w.-]+)\/(.+)$/);
  if (deep && !/^(tree|blob)\//.test(deep[3]!)) return { owner: deep[1]!, repo: deep[2]!, path: cleanPath(deep[3]!) };
  return undefined;
}

function cleanPath(p: string): string {
  const parts = p.split("/").filter((x) => x && x !== ".");
  // A link to SKILL.md itself means its folder.
  if (parts.length && /^skill\.md$/i.test(parts.at(-1)!)) parts.pop();
  return parts.join("/");
}

async function fetchSkills(input: string, userDir: string, signal?: AbortSignal): Promise<Fetched> {
  const src = parseSkillSource(input);
  if (!src) throw new Error(`"${input}" isn't a GitHub repository or folder. Use owner/repo, owner/repo/folder, or a github.com address.`);
  const meta = await githubApi<{ default_branch: string; full_name: string; html_url: string }>(`/repos/${src.owner}/${src.repo}`, signal).catch((e: Error) => {
    throw new Error(e.message === "not found" ? `There's no repository ${src.owner}/${src.repo}, or it's private and Athena isn't logged in to GitHub (gh auth login).` : e.message);
  });
  const [owner, repo] = meta.full_name.split("/") as [string, string];
  const ref = src.ref ?? meta.default_branch;
  const auth = await githubToken();
  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/tarball/${encodeURIComponent(ref)}`, {
    signal,
    headers: { "user-agent": "Athena", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
  });
  if (res.status === 404) throw new Error(`${meta.full_name} has no branch, tag or commit "${ref}".`);
  if (!res.ok || !res.body) throw new Error(`Couldn't download ${meta.full_name} (GitHub answered ${res.status}).`);

  const prefix = src.path ? `${src.path}/` : "";
  const files = new Map<string, { data: Buffer; mode: number }>();
  const complete = await untar(
    res.body,
    (f) => {
      if (f.path === src.path || f.path.startsWith(prefix)) files.set(f.path, { data: f.data, mode: f.mode });
    },
    MAX_DOWNLOAD,
  );
  if (!complete) throw new Error(`${meta.full_name} is too big to download whole; point at the folder that holds the skills.`);
  if (!files.size) throw new Error(src.path ? `${meta.full_name} has no folder "${src.path}" on ${ref}.` : `${meta.full_name} is empty.`);

  // Skill folders: where a SKILL.md is, outside hidden folders (copies for other programs) unless asked for one.
  const hidden = (dir: string) => dir.slice(prefix.length).split("/").some((p) => p.startsWith("."));
  let dirs = [...files.keys()]
    .filter((p) => /(^|\/)skill\.md$/i.test(p))
    .map((p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : ""))
    .filter((d) => !hidden(d))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  // Not one inside another skill's folder (an example or a template it carries).
  dirs = dirs.filter((d, i) => !dirs.slice(0, i).some((o) => o === "" || d.startsWith(`${o}/`)));

  const skills: Fetched["skills"] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const inDir = new Map<string, { data: Buffer; mode: number }>();
    for (const [p, f] of files) if (dir === "" || p.startsWith(`${dir}/`)) inDir.set(dir ? p.slice(dir.length + 1) : p, f);
    const skillFile = [...inDir.keys()].find((p) => /^skill\.md$/i.test(p))!;
    const { meta: fm, body } = parseFrontMatter(inDir.get(skillFile)!.data.toString("utf8"));
    const folder = dir ? dir.slice(dir.lastIndexOf("/") + 1) : repo;
    const name = [fm.name, folder].map((n) => n?.trim()).find((n) => n && NAME.test(n)) ?? folder.replace(/[^\w.-]/g, "-");
    if (seen.has(name.toLowerCase())) continue; // the same skill again, deeper: the first (shallowest) wins
    seen.add(name.toLowerCase());
    const description = (fm.description || body.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim() || "").slice(0, 1024);
    let installed: FoundSkill["installed"];
    const existing = await fs.readFile(path.join(userDir, "skills", name, SOURCE_FILE), "utf8").then((t) => JSON.parse(t) as SkillSource, () => undefined);
    if (existing) installed = existing.owner.toLowerCase() === owner.toLowerCase() && existing.repo.toLowerCase() === repo.toLowerCase() && existing.path === dir ? "same" : "other";
    else if (await fs.stat(path.join(userDir, "skills", name)).catch(() => undefined)) installed = "other";
    const bytes = [...inDir.values()].reduce((n, f) => n + f.data.length, 0);
    skills.push({ name, path: dir, description, files: inDir.size, bytes, ...(installed ? { installed } : {}), files_: inDir });
  }
  return { owner, repo, ref, url: meta.html_url, skills };
}

/** The skills a GitHub repository or folder holds, without installing anything. */
export async function findSkills(input: string, opts: { userDir?: string; signal?: AbortSignal } = {}): Promise<{ repo: string; ref: string; skills: FoundSkill[] }> {
  const f = await fetchSkills(input, opts.userDir ?? CONFIG_DIR, opts.signal);
  return { repo: `${f.owner}/${f.repo}`, ref: f.ref, skills: f.skills.map(({ files_: _, ...s }) => s) };
}

export interface ImportResult {
  repo: string;
  imported: { name: string; files: number; updated: boolean }[];
  skipped: { name: string; reason: string }[];
}

/**
 * Install skills from a GitHub repository or folder into the person's skills folder: the ones named, or all it
 * holds. A skill imported from the same place before is updated; one of the same name from elsewhere (or written
 * by hand) is kept unless `replace` is set.
 */
export async function importSkills(input: string, opts: { userDir?: string; names?: string[]; replace?: boolean; signal?: AbortSignal } = {}): Promise<ImportResult> {
  const userDir = opts.userDir ?? CONFIG_DIR;
  const f = await fetchSkills(input, userDir, opts.signal);
  if (!f.skills.length) throw new Error(`No skills in ${f.owner}/${f.repo}${parseSkillSource(input)?.path ? ` under ${parseSkillSource(input)!.path}` : ""}: a skill is a folder with a SKILL.md.`);
  const wanted = opts.names?.length ? f.skills.filter((s) => opts.names!.includes(s.name)) : f.skills;
  const result: ImportResult = { repo: `${f.owner}/${f.repo}`, imported: [], skipped: [] };
  for (const n of opts.names ?? []) if (!f.skills.some((s) => s.name === n)) result.skipped.push({ name: n, reason: "not in that repository" });

  const skillsDir = path.join(userDir, "skills");
  await fs.mkdir(skillsDir, { recursive: true });
  for (const s of wanted) {
    if (s.installed === "other" && !opts.replace) {
      result.skipped.push({ name: s.name, reason: "you already have a skill with this name from somewhere else" });
      continue;
    }
    // Written beside the old one first, then swapped in, so a failure leaves the installed skill as it was.
    const staging = path.join(skillsDir, `.import-${randomUUID()}`);
    try {
      for (const [rel, file] of s.files_) {
        const target = path.resolve(staging, /^skill\.md$/i.test(rel) ? "SKILL.md" : rel);
        if (!target.startsWith(staging + path.sep)) continue;
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.writeFile(target, file.data, { mode: file.mode & 0o111 ? 0o755 : 0o644 });
      }
      const source: SkillSource = { url: `${f.url}/tree/${f.ref}${s.path ? `/${s.path}` : ""}`, owner: f.owner, repo: f.repo, ref: f.ref, path: s.path, importedAt: Date.now() };
      await fs.writeFile(path.join(staging, SOURCE_FILE), JSON.stringify(source, null, 2));
      const dest = path.join(skillsDir, s.name);
      await fs.rm(dest, { recursive: true, force: true });
      await fs.rename(staging, dest);
      result.imported.push({ name: s.name, files: s.files, updated: s.installed === "same" });
    } finally {
      await fs.rm(staging, { recursive: true, force: true });
    }
  }
  return result;
}
