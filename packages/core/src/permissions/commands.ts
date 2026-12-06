// Decides which shell commands need a yes from the person before they run.
// Commands run on the host (like Claude Code), so anything that deletes,
// discards work, touches the system, or escalates privileges always asks.
// This is a safety net for honest mistakes, not a sandbox against a hostile
// model: it parses common shell shapes, and when unsure it asks.

import path from "node:path";
import { isInside } from "../tools/paths.ts";

export interface CommandVerdict {
  ask: boolean;
  reasons: string[];
}

const DELETE_CMDS = new Set(["rm", "rmdir", "unlink", "shred", "trash", "trash-put"]);
const PRIVILEGE_CMDS = new Set(["sudo", "su", "doas", "pkexec"]);
const SYSTEM_CMDS = new Set([
  "mkfs", "dd", "fdisk", "sfdisk", "parted", "wipefs", "mkswap", "swapoff", "mount", "umount",
  "shutdown", "reboot", "poweroff", "halt", "init", "systemctl", "service", "crontab",
  "useradd", "userdel", "usermod", "passwd", "chpasswd", "visudo", "iptables", "ufw",
]);
// Windows (PowerShell and cmd), for folders on Windows computers. Names there ignore case.
const WIN_DELETE = new Set(["remove-item", "ri", "del", "erase", "rd", "clear-content", "clc", "clear-recyclebin"]);
const WIN_SYSTEM = new Set([
  "format", "format-volume", "clear-disk", "initialize-disk", "remove-partition", "diskpart", "bcdedit", "reg", "regedit", "schtasks", "netsh", "sc",
  "set-executionpolicy", "stop-computer", "restart-computer", "new-service", "set-service", "remove-service", "new-localuser", "remove-localuser", "set-localuser", "add-localgroupmember",
]);
const WIN_KILL = new Set(["stop-process", "spps", "taskkill"]);
const WIN_TEXT = new Set(["invoke-expression", "iex"]);
const WIN_SHELLS = new Set(["powershell", "pwsh", "cmd"]);

const PREFIX_CMDS = new Set(["env", "nohup", "nice", "time", "timeout", "xargs", "command", "exec", "stdbuf"]);

/** Split a command line into simple commands at ; && || | & and newlines, and pull out $( ) and backtick bodies. */
export function splitCommands(cmd: string): string[] {
  const out: string[] = [];
  const subs = [...cmd.matchAll(/\$\(([^()]*)\)|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? "");
  for (const s of subs) out.push(...splitCommands(s));
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (quote) {
      cur += c;
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && i + 1 < cmd.length) cur += cmd[++i];
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      cur += c;
    } else if (c === "\\" && i + 1 < cmd.length) {
      cur += c + cmd[++i];
    } else if (c === ";" || c === "\n" || c === "|" || c === "&") {
      if (c === "&" && cmd[i + 1] === ">") {
        cur += c;
        continue;
      }
      if (cur.trim()) out.push(cur.trim());
      cur = "";
      if ((c === "|" || c === "&") && cmd[i + 1] === c) i++;
    } else cur += c;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

export function words(simple: string): string[] {
  const out: string[] = [];
  const re = /'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g;
  for (const m of simple.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? "");
  return out;
}

function baseName(word: string): string {
  return path.basename(word.replace(/\\/g, "/"));
}

/** A Windows command's name as it's matched: lower case, without .exe. */
function winName(name: string): string {
  return name.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, "");
}

/**
 * `roots` are the folders the model may write to freely: the workspace first
 * (relative paths resolve against it), then e.g. its scratch folder.
 */
export function classifyCommand(command: string, roots: string | string[], opts: { windows?: boolean } = {}): CommandVerdict {
  const all = Array.isArray(roots) ? roots : [roots];
  const cwd = all[0]!;
  const reasons = new Set<string>();
  const outside = (p: string) => {
    if (!p || p.startsWith("-")) return false;
    const expanded = p.startsWith("~") ? path.join(process.env.HOME ?? "/", p.slice(1)) : p;
    if (expanded === "/" || expanded === "/*") return true;
    const abs = path.resolve(cwd, expanded);
    return !all.some((root) => isInside(root, abs));
  };

  if (/:\s*\(\s*\)\s*\{/.test(command)) reasons.add("looks like a fork bomb");
  if (/\b(curl|wget)\b[^|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(command)) reasons.add("runs a script downloaded from the internet");

  for (const simple of splitCommands(command)) {
    let w = words(simple);
    // Skip leading VAR=value assignments and wrapper commands.
    while (w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]!) || PREFIX_CMDS.has(baseName(w[0]!)))) {
      const name = baseName(w[0]!);
      w = w.slice(1);
      if (name === "timeout" && w.length && /^\d/.test(w[0]!)) w = w.slice(1);
      while (w.length && w[0]!.startsWith("-")) w = w.slice(1);
    }
    if (!w.length) continue;
    const name = baseName(w[0]!);
    const args = w.slice(1);

    if (PRIVILEGE_CMDS.has(name)) reasons.add(`runs as another user (${name})`);
    if (DELETE_CMDS.has(name)) reasons.add("deletes files");
    if (SYSTEM_CMDS.has(name) || name.startsWith("mkfs.")) reasons.add(`changes the system (${name})`);
    if (name === "eval" || ((name === "bash" || name === "sh" || name === "zsh") && args.includes("-c"))) {
      reasons.add("runs a command built from text, which can't be checked first");
    }
    if (name === "find" && (args.includes("-delete") || args.some((a, i) => (a === "-exec" || a === "-execdir") && DELETE_CMDS.has(baseName(args[i + 1] ?? ""))))) {
      reasons.add("deletes files");
    }
    if ((name === "chmod" || name === "chown" || name === "chgrp") && (args.some((a) => /^-[a-zA-Z]*R/.test(a) || a === "--recursive") || args.some(outside))) {
      reasons.add(`changes permissions${args.some(outside) ? " outside the workspace" : " recursively"}`);
    }
    if ((name === "mv" || name === "cp" || name === "ln" || name === "install" || name === "tee" || name === "truncate") && args.some(outside)) {
      reasons.add(`writes outside the workspace (${name})`);
    }
    if (name === "kill" || name === "killall" || name === "pkill") reasons.add("stops running processes");
    const win = opts.windows ? winName(name) : "";
    if (WIN_DELETE.has(win) || (win === "rmdir" && !DELETE_CMDS.has(name))) reasons.add("deletes files");
    if (WIN_SYSTEM.has(win)) reasons.add(`changes the system (${name})`);
    if (WIN_KILL.has(win)) reasons.add("stops running processes");
    if (WIN_TEXT.has(win) || (WIN_SHELLS.has(win) && args.some((a) => /^([-/](c|command|encodedcommand|e|ec|k))$/i.test(a)))) {
      reasons.add("runs a command built from text, which can't be checked first");
    }
    const install = installOutsideProject(name, args, w[0]!, all);
    if (install) reasons.add(install);
    if (name === "gh" && ghKind(args) === "outward") reasons.add("posts to GitHub or changes something there");
    if (name === "git") {
      const sub = args.find((a) => !a.startsWith("-"));
      const rest = args.join(" ");
      if (sub === "push" && /(^|\s)(-f|--force|--force-with-lease|--delete|-d)(\s|=|$)/.test(rest)) reasons.add("force-pushes or deletes a remote branch");
      if (sub === "reset" && /--hard/.test(rest)) reasons.add("discards uncommitted work (git reset --hard)");
      if (sub === "clean") reasons.add("deletes untracked files (git clean)");
      if (sub === "checkout" && /(^|\s)(--|\.)(\s|$)/.test(rest)) reasons.add("discards uncommitted changes");
      if (sub === "restore") reasons.add("discards uncommitted changes");
      if (sub === "rm") reasons.add("deletes files");
      if (sub === "branch" && /(^|\s)-D(\s|$)/.test(rest)) reasons.add("deletes a branch");
      if (sub === "stash" && /\b(drop|clear)\b/.test(rest)) reasons.add("deletes stashed work");
    }
    // Output redirection to a file outside the workspace or to a device.
    for (const m of simple.matchAll(/(?:^|[^0-9&])>>?\s*("[^"]*"|'[^']*'|[^\s;&|]+)/g)) {
      const target = m[1]!.replace(/^["']|["']$/g, "");
      if (target.startsWith("/dev/") && !/^\/dev\/(null|stdout|stderr|tty)$/.test(target)) reasons.add("writes to a device");
      else if (!target.startsWith("/dev/") && !target.startsWith("&") && outside(target)) reasons.add("writes outside the workspace");
    }
  }
  return { ask: reasons.size > 0, reasons: [...reasons] };
}

// The GitHub CLI. Looking is free; anything that posts, edits, merges, deletes
// or triggers something on GitHub always asks, whatever the mode, because it
// reaches other people. Commands that only change this computer (gh repo
// clone, gh pr checkout) are ordinary commands.
const GH_READ = new Set(["list", "view", "status", "diff", "checks", "search", "download", "watch", "verify", "ls"]);
const GH_LOCAL = new Set(["clone", "checkout", "setup-git", "login", "logout", "refresh", "switch", "token", "completion", "help", "version", "--version", "--help", "-h"]);

/** "read" (looks only), "local" (changes only this computer) or "outward" (changes GitHub). */
export function ghKind(args: string[]): "read" | "local" | "outward" {
  const words = args.filter((a) => !a.startsWith("-"));
  const [group, action] = words;
  if (!group || GH_LOCAL.has(group)) return "local";
  if (group === "search" || group === "browse" || group === "status") return "read";
  if (group === "auth") return action === "status" ? "read" : "local";
  if (group === "api") {
    // GET unless a method or fields say otherwise (fields make gh send a POST).
    const i = args.findIndex((a) => a === "-X" || a === "--method" || a.startsWith("--method=") || a.startsWith("-X"));
    const method = i < 0 ? "GET" : (args[i]!.includes("=") ? args[i]!.split("=")[1]! : args[i]!.length > 2 && args[i]!.startsWith("-X") ? args[i]!.slice(2) : args[i + 1] ?? "").toUpperCase();
    const fields = args.some((a) => /^(-f|-F|--field|--raw-field|--input)(=|$)/.test(a));
    return method === "GET" && !fields ? "read" : "outward";
  }
  if (action && GH_READ.has(action)) return "read";
  if (action && GH_LOCAL.has(action)) return "local";
  return "outward";
}

const SYSTEM_PKG = new Set(["apt", "apt-get", "aptitude", "dnf", "yum", "pacman", "yay", "paru", "zypper", "brew", "snap", "flatpak", "port", "apk", "emerge", "nix-env", "dpkg", "rpm"]);
const PKG_READ = new Set(["search", "show", "list", "info", "policy", "query", "-Q", "-Ss", "-Si", "-l", "-L", "--version", "-v", "help", "outdated", "find", "list-installed", "-q"]);

/**
 * Installing software outside the project (system-wide or for the whole user
 * account) always asks: it changes the computer, not the workspace.
 * Installs into the project (npm install, a venv inside the workspace) don't.
 */
function installOutsideProject(name: string, args: string[], exe: string, roots: string[]): string | undefined {
  const reason = "installs software outside this project (system-wide or for your whole user account)";
  const inProject = (p: string) => p.includes("/") && roots.some((r) => isInside(r, path.resolve(roots[0]!, p)));
  const sub = args.find((a) => !a.startsWith("-"));

  if (SYSTEM_PKG.has(name)) {
    if (!args.length || args.some((a) => PKG_READ.has(a))) return undefined;
    return reason;
  }
  // pip, pip3, python -m pip
  const pipArgs = /^pip[0-9.]*$/.test(name) ? args : /^python[0-9.]*$/.test(name) && args[0] === "-m" && /^pip[0-9.]*$/.test(args[1] ?? "") ? args.slice(2) : undefined;
  if (pipArgs) {
    const pipSub = pipArgs.find((a) => !a.startsWith("-"));
    if (pipSub !== "install" && pipSub !== "uninstall") return undefined;
    if (pipArgs.some((a) => a === "--break-system-packages" || a === "--user")) return reason;
    const target = pipArgs.findIndex((a) => a === "-t" || a === "--target" || a === "--prefix");
    if (target >= 0 && inProject(pipArgs[target + 1] ?? "")) return undefined;
    if (inProject(exe)) return undefined; // .venv/bin/pip or .venv/bin/python inside the workspace
    if (process.env.VIRTUAL_ENV && isInsideAny(process.env.VIRTUAL_ENV, roots)) return undefined;
    return reason;
  }
  // rustup changes the toolchains for the whole user account.
  if (name === "rustup") {
    if (["install", "update", "uninstall", "default"].includes(sub ?? "")) return reason;
    if ((sub === "toolchain" || sub === "component" || sub === "target") && args.some((a) => ["install", "add", "remove", "uninstall"].includes(a))) return reason;
    if (sub === "self") return reason;
    return undefined;
  }
  if (name === "uv") {
    if (sub === "tool" && args.includes("install")) return reason;
    if (sub === "pip" && args.includes("--system")) return reason;
    return undefined;
  }
  if (name === "npm" || name === "pnpm" || name === "bun") {
    if (args.some((a) => a === "-g" || a === "--global" || a === "--location=global")) return reason;
    return undefined;
  }
  if (name === "yarn" && sub === "global") return reason;
  if ((name === "cargo" || name === "go" || name === "gem" || name === "pipx" || name === "rustup") && (sub === "install" || sub === "uninstall" || name === "pipx")) {
    return reason;
  }
  return undefined;
}

function isInsideAny(p: string, roots: string[]): boolean {
  return roots.some((r) => isInside(r, p));
}
