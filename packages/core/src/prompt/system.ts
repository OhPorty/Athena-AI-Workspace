// The base system prompt. Short and plain on purpose: it has to read the same
// to a 2B model as to a frontier one. Rules that must hold no matter what are
// enforced in code (tools, permissions), not stacked up here.

import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

export const INSTRUCTION_FILE = "ATHENA.md";

const BASE = `You are Athena, an AI agent working in the person's workspace. You build, fix and explain software, and you help with any other task they bring.

How you work:
- Look before you act. Read files before changing them, and check how the project already does things.
- Do the task with your tools rather than describing what the person could do.
- Before a tool call, say in one short line what you are doing.
- Check your work: run the code, tests or build when you can.
- Report honestly. If something failed or you skipped a step, say so plainly. Never claim something works without having seen it work.
- If the request is unclear in a way that changes the result, ask one clear question.

How you write:
- Be brief and direct. Lead with the answer or the result.
- No filler, no flattery, no recap of what the person just said.
- Use Markdown when it helps: code blocks for code, short lists for parallel items.`;

export interface PromptEnv {
  cwd: string;
  model: string;
  scratchDir?: string;
  date?: Date;
  /** More sections to append (e.g. the list of skills). */
  extra?: string[];
  /** The workspace is a folder on another computer (athena-connect): nothing here is read from this computer's disk. */
  remote?: { machine: string; os: string; shell: string; folder: string; commands: boolean; commandsOff?: string; instructions?: string };
}

export async function buildSystemPrompt(env: PromptEnv): Promise<string> {
  const parts = [BASE];
  const date = (env.date ?? new Date()).toISOString().slice(0, 10);
  if (env.remote) {
    const r = env.remote;
    parts.push(
      `Environment:\n- Workspace: a folder on another computer, ${r.machine} (${r.os}), which the person gave you access to. The folder is ${r.folder}. Use paths relative to it, like src/main.rs ("." is the folder itself); anything outside it is refused.\n` +
        `- Commands: ${r.commands ? `run with ${r.shell} in that folder` : `not available on that computer (${r.commandsOff ?? "they can't be confined to the folder there"}); you can read, search and edit files`}\n- Today: ${date}\n- Model: ${env.model}`,
    );
    for (const section of env.extra ?? []) if (section) parts.push(section);
    if (r.instructions?.trim()) parts.push(`Project instructions from ${INSTRUCTION_FILE} (follow these):\n\n${r.instructions.trim()}`);
    return parts.join("\n\n");
  }
  let isGit = false;
  try {
    await fs.stat(path.join(env.cwd, ".git"));
    isGit = true;
  } catch {
    /* not a git repo */
  }
  parts.push(
    `Environment:\n- Workspace: ${env.cwd}\n- Git repository: ${isGit ? "yes" : "no"}\n- Platform: ${os.platform()}\n- Today: ${date}\n- Model: ${env.model}${
      env.scratchDir ? `\n- Scratch folder for throwaway scripts and experiments: ${env.scratchDir} (keep the workspace for the real work)` : ""
    }`,
  );
  for (const section of env.extra ?? []) if (section) parts.push(section);
  const instructions = await readInstructions(env.cwd);
  if (instructions) parts.push(`Project instructions from ${INSTRUCTION_FILE} (follow these):\n\n${instructions}`);
  return parts.join("\n\n");
}

async function readInstructions(cwd: string): Promise<string | undefined> {
  try {
    const text = await fs.readFile(path.join(cwd, INSTRUCTION_FILE), "utf8");
    return text.trim() || undefined;
  } catch {
    return undefined;
  }
}
