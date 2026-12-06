// Skills and custom slash commands, both plain Markdown files.
//
// A skill is a folder with SKILL.md (front matter: name, description) and,
// often, files it refers to by paths relative to its folder: references to
// read when needed, scripts to run, templates and fonts. Only the names and
// descriptions are in the model's context; the skill tool loads the full
// instructions when a task needs them, lists the skill's files, and reads them
// by those same relative paths, so a long library of skills costs a few
// lines, not thousands of tokens.
//
// A slash command is a .md file whose body is a prompt; `/name args` sends it
// with $ARGUMENTS (or $1, $2, ...) filled in.
//
// Both are looked up in the project (.athena/) first, then in ~/.athena/.

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { CONFIG_DIR } from "../config.ts";

/** Skills that come with Athena (Word, Excel, PowerPoint, PDF by script). */
export const BUILTIN_SKILLS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../skills");
import { fail, ok, type Tool } from "../tools/types.ts";

export interface Skill {
  name: string;
  description: string;
  dir: string;
  file: string;
  scope: "project" | "user" | "builtin";
  /** Where it was imported from, when it was (see skill-import.ts). */
  source?: SkillSource;
}

/** Written beside an imported skill's SKILL.md, so it can be updated from the same place. */
export interface SkillSource {
  url: string;
  owner: string;
  repo: string;
  ref: string;
  path: string;
  importedAt: number;
}

export const SOURCE_FILE = ".athena-source.json";

export interface SlashCommand {
  name: string;
  description: string;
  file: string;
  body: string;
  scope: "project" | "user";
}

/**
 * Front matter between --- lines, as YAML: skills found online write descriptions over several lines (`>` or `|`)
 * and add nested keys (metadata, allowed-tools). Text values come back as strings, lists joined with commas; other
 * nested values are left out. Front matter that isn't valid YAML (an unquoted colon inside a description is common
 * in hand-written files) is read line by line instead, with indented lines continuing the value above them.
 */
export function parseFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  const m = text.replace(/^\uFEFF/, "").match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  let data: unknown;
  try {
    data = YAML.parse(m[1]!);
  } catch {
    data = undefined;
  }
  if (data && typeof data === "object" && !Array.isArray(data)) {
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") meta[k.toLowerCase()] = String(v).trim();
      else if (Array.isArray(v) && v.every((x) => typeof x !== "object")) meta[k.toLowerCase()] = v.join(", ");
    }
    return { meta, body: m[2]! };
  }
  let key: string | undefined;
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) {
      key = kv[1]!.toLowerCase();
      meta[key] = kv[2]!.trim().replace(/^[>|][-+]?$/, "").replace(/^["']|["']$/g, "");
    } else if (key && /^\s+\S/.test(line)) meta[key] = `${meta[key]} ${line.trim()}`.trim();
  }
  return { meta, body: m[2]! };
}

function roots(cwd: string, kind: "skills" | "commands", userDir = CONFIG_DIR): { dir: string; scope: "project" | "user" }[] {
  return [
    { dir: path.join(cwd, ".athena", kind), scope: "project" },
    { dir: path.join(userDir, kind), scope: "user" },
  ];
}

/**
 * Project skills first, then the person's, then Athena's own. Small models get only those of Athena's marked
 * `small-models: yes` (the rest have them write scripts, where make_file serves them better).
 */
export async function loadSkills(cwd: string, userDir?: string, opts: { builtin?: boolean; smallModel?: boolean } = {}): Promise<Skill[]> {
  const found = new Map<string, Skill>();
  const dirs: { dir: string; scope: Skill["scope"] }[] = [...roots(cwd, "skills", userDir), ...(opts.builtin ? [{ dir: BUILTIN_SKILLS, scope: "builtin" as const }] : [])];
  for (const { dir, scope } of dirs) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const file = path.join(dir, e.name, "SKILL.md");
      const text = await fs.readFile(file, "utf8").catch(() => undefined);
      if (text === undefined) continue;
      const { meta, body } = parseFrontMatter(text);
      if (scope === "builtin" && opts.smallModel && !/^(yes|true)$/i.test(meta["small-models"] ?? "")) continue;
      const name = (meta.name || e.name).trim();
      const description = meta.description || body.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim() || "";
      const source = await fs
        .readFile(path.join(dir, e.name, SOURCE_FILE), "utf8")
        .then((t) => JSON.parse(t) as SkillSource)
        .catch(() => undefined);
      // The open standard allows descriptions up to 1024 characters.
      if (!found.has(name)) found.set(name, { name, description: description.slice(0, 1024), dir: path.join(dir, e.name), file, scope, ...(source ? { source } : {}) });
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export async function loadCommands(cwd: string, userDir?: string): Promise<SlashCommand[]> {
  const found = new Map<string, SlashCommand>();
  for (const { dir, scope } of roots(cwd, "commands", userDir)) {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".md")) continue;
      const file = path.join(dir, e.name);
      const { meta, body } = parseFrontMatter(await fs.readFile(file, "utf8"));
      const name = e.name.slice(0, -3);
      if (!found.has(name)) {
        found.set(name, { name, description: meta.description || body.trim().split("\n")[0]!.slice(0, 120), file, body: body.trim(), scope });
      }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** Fill $ARGUMENTS and $1..$9 into a command body. */
export function expandCommand(cmd: SlashCommand, args: string): string {
  const parts = args.trim() ? args.trim().split(/\s+/) : [];
  let out = cmd.body.replace(/\$ARGUMENTS/g, args.trim());
  out = out.replace(/\$([1-9])/g, (_m, n: string) => parts[Number(n) - 1] ?? "");
  if (!cmd.body.includes("$ARGUMENTS") && !/\$[1-9]/.test(cmd.body) && args.trim()) out += `\n\n${args.trim()}`;
  return out;
}

/** The short list that goes in the system prompt. */
export function describeSkills(skills: Skill[]): string {
  if (!skills.length) return "";
  return `Skills (instructions for specific kinds of work; load one with the skill tool when a task matches):\n${skills
    // Each line is in every prompt, so long descriptions (up to 1024 characters by the standard) are cut short here.
    .map((s) => `- ${s.name}: ${s.description.length > 300 ? `${s.description.slice(0, 299).trimEnd()}…` : s.description}`)
    .join("\n")}`;
}

const MAX_LISTED = 200;
const MAX_READ = 200_000;

/** Every file in a skill's folder, by its path relative to the folder, with its size. */
async function skillFiles(dir: string): Promise<{ path: string; size: number }[]> {
  const out: { path: string; size: number }[] = [];
  const walk = async (rel: string) => {
    for (const e of await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => [])) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (e.name !== ".git" && e.name !== "node_modules" && e.name !== "__pycache__") await walk(p);
      } else if (e.isFile() && p !== "SKILL.md" && p !== SOURCE_FILE) out.push({ path: p, size: (await fs.stat(path.join(dir, p))).size });
    }
  };
  await walk("");
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

const kb = (n: number) => (n < 1024 ? `${n} B` : `${Math.round(n / 1024)} KB`);

export function makeSkillTool(skills: Skill[]): Tool {
  const find = (name: string) => {
    const exact = skills.find((s) => s.name === name) ?? skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
    // Collections name each other with their plugin in front ("superpowers:writing-plans").
    const bare = name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : undefined;
    return exact ?? (bare ? skills.find((s) => s.name.toLowerCase() === bare.toLowerCase()) : undefined);
  };
  return {
    name: "skill",
    description:
      "Load a skill's instructions by name (the skills are listed in your instructions), then follow them for the task at hand. " +
      "A skill often refers to its own files (references, scripts, templates) by paths relative to its folder: read one by passing that path as `file`.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The skill's name" },
        file: { type: "string", description: "A file of the skill to read instead, by the path its instructions use (e.g. reference/forms.md)" },
      },
      required: ["name"],
    },
    async run(args, ctx) {
      const name = String(args.name ?? "").trim();
      const skill = find(name);
      if (!skill) return fail(`No skill named "${name}". Available: ${skills.map((s) => s.name).join(", ") || "none"}.`);
      // A skill's folder holds the scripts and templates it refers to; the other tools may use them without asking.
      // Its siblings too: skills of one collection refer to each other's files (../other-skill/reference.md).
      const root = path.dirname(skill.dir);
      if (!ctx.allowedRoots.includes(root)) ctx.allowedRoots.push(root);

      const wanted = typeof args.file === "string" ? args.file.trim() : "";
      if (wanted) {
        const file = path.resolve(skill.dir, wanted.replace(/^\.\//, ""));
        if (!file.startsWith(root + path.sep)) return fail(`"${wanted}" is outside the skills folder.`);
        const st = await fs.stat(file).catch(() => undefined);
        if (!st?.isFile()) {
          const near = (await skillFiles(skill.dir)).map((f) => f.path).filter((p) => p.endsWith(path.basename(wanted)));
          return fail(`${skill.name} has no file "${wanted}".${near.length ? ` Did you mean ${near.slice(0, 3).join(", ")}?` : ""}`);
        }
        const data = await fs.readFile(file);
        if (data.subarray(0, 8000).includes(0)) return ok(`${file} is a binary file (${kb(st.size)}); use it by its full path.`);
        const text = data.toString("utf8");
        return ok(text.length > MAX_READ ? `${text.slice(0, MAX_READ)}\n\n[Cut at ${MAX_READ} characters of ${text.length}: read the rest from ${file} with the read tool.]` : text);
      }

      const { body } = parseFrontMatter(await fs.readFile(skill.file, "utf8"));
      const files = await skillFiles(skill.dir);
      const listed = files.slice(0, MAX_LISTED).map((f) => `- ${f.path} (${kb(f.size)})`);
      const more = files.length > MAX_LISTED ? `\n- …and ${files.length - MAX_LISTED} more` : "";
      const extra = files.length
        ? `\n\n[This skill's folder is ${skill.dir}. Paths in it are relative to that folder. Read one with skill(name: "${skill.name}", file: "<path>"); ` +
          `run its scripts by their full path (e.g. ${path.join(skill.dir, files.find((f) => /\.(py|sh|js|ts|mjs|cjs)$/.test(f.path))?.path ?? files[0]!.path)}). Its files:\n${listed.join("\n")}${more}]`
        : "";
      return ok(`# Skill: ${skill.name}\n\n${body.trim()}${extra}`);
    },
  };
}
