// Skills and custom slash commands, both plain Markdown files.
//
// A skill is a folder with SKILL.md (front matter: name, description). Only
// the names and one-line descriptions are in the model's context; the skill
// tool loads the full instructions when a task needs them, so a long library
// of skills costs a few lines, not thousands of tokens.
//
// A slash command is a .md file whose body is a prompt; `/name args` sends it
// with $ARGUMENTS (or $1, $2, ...) filled in.
//
// Both are looked up in the project (.athena/) first, then in ~/.athena/.

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
}

export interface SlashCommand {
  name: string;
  description: string;
  file: string;
  body: string;
  scope: "project" | "user";
}

/** Front matter between --- lines: simple `key: value` pairs. */
export function parseFrontMatter(text: string): { meta: Record<string, string>; body: string } {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (kv) meta[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, "");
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
 * Project skills first, then the person's, then Athena's own (which small
 * models don't get: they use make_file instead of writing scripts).
 */
export async function loadSkills(cwd: string, userDir?: string, opts: { builtin?: boolean } = {}): Promise<Skill[]> {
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
      const name = (meta.name || e.name).trim();
      const description = meta.description || body.split("\n").find((l) => l.trim() && !l.startsWith("#"))?.trim() || "";
      if (!found.has(name)) found.set(name, { name, description: description.slice(0, 300), dir: path.join(dir, e.name), file, scope });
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
    .map((s) => `- ${s.name}: ${s.description}`)
    .join("\n")}`;
}

export function makeSkillTool(skills: Skill[]): Tool {
  return {
    name: "skill",
    description: "Load a skill's full instructions by name (the skills are listed in your instructions). Follow them for the task at hand.",
    readOnly: true,
    parameters: { type: "object", properties: { name: { type: "string", description: "The skill's name" } }, required: ["name"] },
    async run(args, ctx) {
      const name = String(args.name ?? "").trim();
      const skill = skills.find((s) => s.name === name) ?? skills.find((s) => s.name.toLowerCase() === name.toLowerCase());
      if (!skill) return fail(`No skill named "${name}". Available: ${skills.map((s) => s.name).join(", ") || "none"}.`);
      const { body } = parseFrontMatter(await fs.readFile(skill.file, "utf8"));
      // A skill's folder may hold scripts or templates it refers to; let the tools read them without asking.
      if (!ctx.allowedRoots.includes(skill.dir)) ctx.allowedRoots.push(skill.dir);
      const files = (await fs.readdir(skill.dir).catch(() => [])).filter((f) => f !== "SKILL.md");
      const extra = files.length ? `\n\n[Files in this skill's folder (${skill.dir}): ${files.join(", ")}]` : "";
      return ok(`# Skill: ${skill.name}\n\n${body.trim()}${extra}`);
    },
  };
}
