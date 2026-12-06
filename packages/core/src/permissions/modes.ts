// Permission modes, chosen per session (and switchable during it):
//   ask        asks before file changes and before commands that aren't read-only
//   auto-edit  file changes in the workspace run; other commands still ask
//   full-auto  everything runs, except the always-ask list
//   plan       read-only: look around, then propose a plan for approval
// In every mode, deleting, discarding work, system changes and anything
// outside the workspace still ask (see commands.ts and the file tools).

import { ghKind, splitCommands, words } from "./commands.ts";
import path from "node:path";

export type PermissionMode = "ask" | "auto-edit" | "full-auto" | "plan";
export const PERMISSION_MODES: PermissionMode[] = ["ask", "auto-edit", "full-auto", "plan"];

export const MODE_LABELS: Record<PermissionMode, string> = {
  ask: "ask before edits",
  "auto-edit": "auto-accept edits",
  "full-auto": "full auto",
  plan: "plan (read-only)",
};

const READ_ONLY = new Set([
  "ls", "cat", "head", "tail", "wc", "pwd", "echo", "printf", "grep", "egrep", "fgrep", "rg", "find", "tree", "file", "stat",
  "du", "df", "which", "whereis", "type", "env", "printenv", "date", "uname", "whoami", "id", "hostname", "sort", "uniq",
  "cut", "tr", "diff", "cmp", "less", "more", "basename", "dirname", "realpath", "readlink", "md5sum", "sha256sum", "true",
  "jq", "column", "nl", "od", "xxd", "hexdump", "strings", "test", "[", "ps", "free", "uptime", "nproc", "lsof",
]);
const GIT_READ_ONLY = new Set(["status", "diff", "log", "show", "branch", "remote", "rev-parse", "ls-files", "blame", "describe", "tag", "config", "grep", "shortlog"]);

/** True when every part of the command only reads. Used to let looking around run without asking. */
export function isReadOnlyCommand(command: string): boolean {
  if (/(^|[^0-9&>])>>?\s*(?!\/dev\/null)\S/.test(command)) return false; // writes a file by redirection
  const parts = splitCommands(command);
  if (!parts.length) return false;
  return parts.every((simple) => {
    const w = words(simple);
    const name = path.basename(w[0] ?? "");
    if (name === "git") {
      const sub = w.slice(1).find((a) => !a.startsWith("-"));
      if (!sub || !GIT_READ_ONLY.has(sub)) return false;
      if (sub === "branch" && w.some((a) => /^-[dDmMcC]$|^--(delete|move|copy)$/.test(a))) return false;
      if ((sub === "tag" || sub === "remote" || sub === "config") && w.length > 2 && !w.some((a) => /^-l$|^--list$|^-v$|^--get/.test(a))) return false;
      return true;
    }
    if (name === "gh") return ghKind(w.slice(1)) === "read";
    // Checking Rust code only builds into target/; it never changes the source.
    if (name === "cargo") {
      const sub = w.slice(1).find((a) => !a.startsWith("-") && !a.startsWith("+"));
      if (sub === "clippy") return !w.some((a) => a === "--fix" || a.startsWith("--fix="));
      return ["check", "tree", "metadata", "version", "--version", "-V"].includes(sub ?? w[1] ?? "");
    }
    if (name === "find") return !w.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(a));
    if (name === "sort") return !w.some((a) => /^-o|^--output/.test(a));
    return READ_ONLY.has(name);
  });
}

/**
 * Whether this call needs a yes in this mode (beyond the always-ask checks the
 * tools do themselves). Returns the reason to show, or undefined.
 */
export function modeApproval(mode: PermissionMode, toolName: string, readOnly: boolean, args: Record<string, unknown>): string | undefined {
  if (readOnly || mode === "full-auto" || mode === "plan") return undefined;
  if (toolName === "bash") {
    if (isReadOnlyCommand(String(args.command ?? ""))) return undefined;
    return "This session asks before running commands that change things.";
  }
  if (toolName.startsWith("mcp__")) return `This session asks before using ${toolName.split("__")[1]} tools that can change things.`;
  if (mode === "ask") return "This session asks before changing files.";
  return undefined;
}

/** In plan mode only read-only tools and read-only commands are available. */
export function allowedInPlan(toolName: string, readOnly: boolean, args: Record<string, unknown>): boolean {
  if (readOnly) return true;
  if (toolName === "bash") return isReadOnlyCommand(String(args.command ?? ""));
  return false;
}
