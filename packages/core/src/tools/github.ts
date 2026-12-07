// Looking through a GitHub repository as a whole: overview, tree, any file,
// and a search across all of it.
//
// web_fetch on github.com shows one rendered page at a time, so a model that
// only has that sees a few pages and guesses. This downloads the repository
// once (one tarball), keeps its text files in memory for a while, and answers
// tree, read and search from that copy. Private repositories work when the
// person is logged in with the GitHub CLI (or GH_TOKEN is set). The hosts are
// fixed, so the model can't point this anywhere else. Read only: issues, pull
// requests and other GitHub actions go through gh in bash, where anything that
// changes GitHub asks first.

import { execFile } from "node:child_process";
import { createGunzip } from "node:zlib";
import { fail, ok, type Tool } from "./types.ts";

const API = "https://api.github.com";
const TTL_MS = 30 * 60_000;
const MAX_CACHED = 4;
const MAX_FILE_BYTES = 250_000;
const MAX_TOTAL_BYTES = 24_000_000;
const MAX_DOWNLOAD_BYTES = 150_000_000;
const SEARCH_LIMIT = 50;
const READ_LINES = 2000;
const SKIP_FILE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|composer\.lock|go\.sum)$|\.(min\.js|min\.css|map)$/;

interface Entry {
  path: string;
  type: "file" | "dir";
  size: number;
}

interface Repo {
  key: string;
  owner: string;
  name: string;
  ref: string;
  meta: { description?: string; stars?: number; language?: string; topics?: string[]; private?: boolean; url: string; defaultBranch: string };
  entries: Entry[];
  /** Text files kept in memory, by path. */
  files: Map<string, string>;
  /** Why some files aren't in memory. */
  skipped: { big: number; binary: number; generated: number; budget: number };
  partial: boolean;
  loadedAt: number;
}

const cache = new Map<string, Repo>();

let token: Promise<string | undefined> | undefined;
/** GH_TOKEN / GITHUB_TOKEN, else the GitHub CLI's login, else none (public repos only). */
export function githubToken(): Promise<string | undefined> {
  token ??= (async () => {
    const env = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (env) return env;
    return new Promise<string | undefined>((resolve) => {
      execFile("gh", ["auth", "token"], { timeout: 5000 }, (err, out) => resolve(err ? undefined : out.trim() || undefined));
    });
  })();
  return token;
}

/** "owner/name", "owner/name@ref" or a github.com URL (…/tree/<ref>/…). */
export function parseRepo(spec: string): { owner: string; name: string; ref?: string; path?: string } | undefined {
  const s = spec.trim().replace(/\.git$/, "");
  const url = s.match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:\/(?:tree|blob)\/([^/]+)(?:\/(.*))?)?\/?$/i);
  if (url) return { owner: url[1]!, name: url[2]!, ref: url[3], path: url[4] };
  const short = s.match(/^([\w.-]+)\/([\w.-]+?)(?:@(.+))?$/);
  if (short) return { owner: short[1]!, name: short[2]!, ref: short[3] };
  return undefined;
}

export async function githubApi<T>(pathname: string, signal?: AbortSignal): Promise<T> {
  const auth = await githubToken();
  const res = await fetch(`${API}${pathname}`, {
    signal,
    headers: { accept: "application/vnd.github+json", "user-agent": "Athena", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
  });
  if (res.status === 404) throw new Error("not found");
  if (res.status === 403 || res.status === 429) {
    const reset = Number(res.headers.get("x-ratelimit-reset"));
    throw new Error(`GitHub's rate limit was reached${reset ? ` (resets at ${new Date(reset * 1000).toLocaleTimeString()})` : ""}. Logging in with the GitHub CLI raises it.`);
  }
  if (!res.ok) throw new Error(`GitHub answered ${res.status}`);
  return (await res.json()) as T;
}

const looksBinary = (b: Buffer) => b.subarray(0, 8000).includes(0);

/** One file from a tarball: its path below the top folder, its bytes, and its permission bits. */
export interface TarFile {
  path: string;
  data: Buffer;
  mode: number;
}

/**
 * Read a .tar.gz stream file by file. GitHub's tarballs put everything under one top folder, which is dropped.
 * Only regular files are passed on (no links). Returns false when the download went past `maxBytes` and was cut off.
 */
export async function untar(body: ReadableStream<Uint8Array>, onFile: (f: TarFile) => void, maxBytes = MAX_DOWNLOAD_BYTES): Promise<boolean> {
  const gunzip = createGunzip();
  let pending: Buffer = Buffer.alloc(0);
  let longName: string | undefined;
  let downloaded = 0;
  let complete = true;
  const reader = body.getReader();
  const pump = (async () => {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      downloaded += value.length;
      if (downloaded > maxBytes) {
        complete = false;
        await reader.cancel();
        break;
      }
      if (!gunzip.write(value)) await new Promise((r) => gunzip.once("drain", r));
    }
    gunzip.end();
  })();
  try {
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (pending.length >= 512) {
        const header = pending.subarray(0, 512);
        if (header.every((b) => b === 0)) {
          pending = pending.subarray(512);
          continue;
        }
        const size = parseInt(header.subarray(124, 136).toString().replace(/\0.*$/s, "").trim() || "0", 8);
        const padded = Math.ceil(size / 512) * 512;
        if (pending.length < 512 + padded) break;
        const type = String.fromCharCode(header[156]!);
        const data = pending.subarray(512, 512 + size);
        pending = pending.subarray(512 + padded);
        const field = (a: number, b: number) => header.subarray(a, b).toString().replace(/\0.*$/s, "");
        if (type === "x") {
          longName = data.toString().match(/\d+ path=([^\n]*)\n/)?.[1];
          continue;
        }
        if (type === "g") continue;
        const prefix = field(345, 500);
        const full = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
        longName = undefined;
        const rel = full.split("/").slice(1).join("/").replace(/\/$/, "");
        if (!rel || (type !== "0" && type !== "\0")) continue;
        onFile({ path: rel, data: Buffer.from(data), mode: parseInt(field(100, 108).trim() || "644", 8) });
      }
    }
  } catch (err) {
    // A download cut off at the limit ends mid-stream, which gzip reports as an error: what arrived is still good.
    if (complete) throw err;
  }
  await pump;
  return complete;
}

/** Keep a repository's text files in memory, within the budgets. */
async function readTarball(body: ReadableStream<Uint8Array>, repo: Repo): Promise<void> {
  let total = 0;
  const complete = await untar(body, ({ path: rel, data }) => {
    const size = data.length;
    if (size > MAX_FILE_BYTES) repo.skipped.big++;
    else if (SKIP_FILE.test(rel)) repo.skipped.generated++;
    else if (looksBinary(data)) repo.skipped.binary++;
    else if (total + size > MAX_TOTAL_BYTES) repo.skipped.budget++;
    else {
      repo.files.set(rel, data.toString("utf8"));
      total += size;
    }
  });
  if (!complete) repo.partial = true;
}

async function load(owner: string, name: string, ref: string | undefined, signal?: AbortSignal): Promise<Repo> {
  for (const [k, r] of cache) if (Date.now() - r.loadedAt > TTL_MS) cache.delete(k);
  const meta = await githubApi<{ default_branch: string; description?: string; stargazers_count?: number; language?: string; topics?: string[]; private?: boolean; html_url: string; full_name: string }>(
    `/repos/${owner}/${name}`,
    signal,
  ).catch((e: Error) => {
    throw new Error(e.message === "not found" ? `There's no repository ${owner}/${name}, or it's private and Athena isn't logged in to GitHub (gh auth login).` : e.message);
  });
  const useRef = ref ?? meta.default_branch;
  const key = `${meta.full_name}@${useRef}`.toLowerCase();
  const hit = cache.get(key);
  if (hit) return hit;

  const [own, repoName] = meta.full_name.split("/") as [string, string];
  const tree = await githubApi<{ tree: { path: string; type: string; size?: number }[]; truncated: boolean }>(`/repos/${own}/${repoName}/git/trees/${encodeURIComponent(useRef)}?recursive=1`, signal).catch(
    (e: Error) => {
      throw new Error(e.message === "not found" ? `${meta.full_name} has no branch, tag or commit "${useRef}".` : e.message);
    },
  );
  const repo: Repo = {
    key,
    owner: own,
    name: repoName,
    ref: useRef,
    meta: { description: meta.description ?? undefined, stars: meta.stargazers_count, language: meta.language ?? undefined, topics: meta.topics, private: meta.private, url: meta.html_url, defaultBranch: meta.default_branch },
    entries: tree.tree.filter((t) => t.type === "blob" || t.type === "tree").map((t) => ({ path: t.path, type: t.type === "tree" ? "dir" : "file", size: t.size ?? 0 })),
    files: new Map(),
    skipped: { big: 0, binary: 0, generated: 0, budget: 0 },
    partial: tree.truncated,
    loadedAt: Date.now(),
  };
  const auth = await githubToken();
  const res = await fetch(`${API}/repos/${own}/${repoName}/tarball/${encodeURIComponent(useRef)}`, {
    signal,
    headers: { "user-agent": "Athena", ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
  });
  if (!res.ok || !res.body) throw new Error(`Couldn't download ${meta.full_name} (GitHub answered ${res.status}).`);
  await readTarball(res.body, repo);
  cache.set(key, repo);
  while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
  return repo;
}

function coverage(r: Repo): string {
  const files = r.entries.filter((e) => e.type === "file").length;
  const left = Object.entries(r.skipped).filter(([, n]) => n > 0);
  const names: Record<string, string> = { big: "too large", binary: "binary", generated: "lockfiles or minified", budget: "beyond the size budget" };
  const why = left.length ? ` Not loaded: ${left.map(([k, n]) => `${n} ${names[k]}`).join(", ")}.` : "";
  return `${r.files.size} of ${files} files loaded for reading and search.${why}${r.partial ? " The repository is very large, so some of it is missing." : ""}`;
}

function overview(r: Repo): string {
  const m = r.meta;
  const top = r.entries.filter((e) => !e.path.includes("/")).sort((a, b) => (a.type === b.type ? a.path.localeCompare(b.path) : a.type === "dir" ? -1 : 1));
  const readme = [...r.files.keys()].find((p) => /^readme(\.(md|rst|txt|markdown))?$/i.test(p));
  const text = readme ? r.files.get(readme)! : "";
  return [
    `${r.owner}/${r.name} @ ${r.ref}${m.private ? " (private)" : ""} — ${m.url}`,
    [m.description, m.language && `Language: ${m.language}`, m.stars !== undefined && `${m.stars} stars`, m.topics?.length && `Topics: ${m.topics.join(", ")}`].filter(Boolean).join(" · "),
    coverage(r),
    "",
    "Top level:",
    ...top.map((e) => `  ${e.path}${e.type === "dir" ? "/" : ""}`),
    ...(readme ? ["", `${readme}:`, text.length > 4000 ? `${text.slice(0, 4000)}\n[… README continues; read it for the rest]` : text] : []),
  ].join("\n");
}

function tree(r: Repo, dir: string, depth: number): string {
  const base = dir.replace(/^\/+|\/+$/g, "");
  if (base && !r.entries.some((e) => e.type === "dir" && e.path === base)) return `No folder ${base} in ${r.owner}/${r.name}.`;
  const prefix = base ? `${base}/` : "";
  const lines: string[] = [];
  const rows = r.entries
    .filter((e) => e.path.startsWith(prefix) && e.path.slice(prefix.length).split("/").length <= depth)
    .sort((a, b) => a.path.localeCompare(b.path));
  for (const e of rows.slice(0, 400)) {
    const rel = e.path.slice(prefix.length);
    const indent = "  ".repeat(rel.split("/").length - 1);
    lines.push(`${indent}${rel.split("/").pop()}${e.type === "dir" ? "/" : ` (${e.size < 1024 ? `${e.size} B` : `${Math.round(e.size / 1024)} KB`})`}`);
  }
  if (rows.length > 400) lines.push(`[… ${rows.length - 400} more; list a subfolder]`);
  return `${r.owner}/${r.name}/${base} (depth ${depth}):\n${lines.join("\n") || "(empty)"}`;
}

function read(r: Repo, file: string, offset = 1, limit = READ_LINES): string | undefined {
  const p = file.replace(/^\/+/, "");
  const text = r.files.get(p);
  if (text === undefined) return undefined;
  const lines = text.split("\n");
  const start = Math.max(1, offset);
  const chunk = lines.slice(start - 1, start - 1 + limit);
  const more = lines.length > start - 1 + limit ? `\n[${lines.length - (start - 1 + limit)} more lines; read with offset ${start + limit}]` : "";
  return `${r.owner}/${r.name}/${p} (${lines.length} lines):\n${chunk.map((l, i) => `${start + i}\t${l.length > 2000 ? `${l.slice(0, 2000)}…` : l}`).join("\n")}${more}`;
}

function search(r: Repo, query: string, under: string, regex: boolean): string {
  let re: RegExp;
  try {
    re = regex ? new RegExp(query, "i") : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
  } catch (e) {
    return `Not a valid pattern: ${(e as Error).message}`;
  }
  const prefix = under.replace(/^\/+|\/+$/g, "");
  const hits: string[] = [];
  let count = 0;
  let filesHit = 0;
  for (const [p, text] of r.files) {
    if (prefix && !p.startsWith(`${prefix}/`) && p !== prefix) continue;
    let inFile = false;
    if (re.test(p)) {
      count++;
      inFile = true;
      if (hits.length < SEARCH_LIMIT) hits.push(`${p}: (file name matches)`);
    }
    text.split("\n").forEach((line, i) => {
      if (!re.test(line)) return;
      count++;
      inFile = true;
      if (hits.length < SEARCH_LIMIT) hits.push(`${p}:${i + 1}: ${line.trim().slice(0, 200)}`);
    });
    if (inFile) filesHit++;
  }
  if (!count) return `No matches for "${query}" in ${r.owner}/${r.name}${prefix ? `/${prefix}` : ""}. ${coverage(r)}`;
  return `${count} matches in ${filesHit} files${count > SEARCH_LIMIT ? ` (first ${SEARCH_LIMIT} shown; narrow with path)` : ""}:\n${hits.join("\n")}`;
}

export const githubRepoTool: Tool = {
  name: "github_repo",
  readOnly: true,
  description:
    "Explore a GitHub repository without cloning it: overview (description, top-level files, README), tree (folders and files), read (a file, numbered lines), search (text across every file). " +
    'repo is "owner/name", "owner/name@branch-or-tag" or a github.com URL. The first call downloads the repository; later calls are instant. ' +
    "To get a working copy, use git clone in bash. For issues and pull requests, use the gh command in bash.",
  parameters: {
    type: "object",
    properties: {
      repo: { type: "string", description: 'e.g. "vitejs/vite" or https://github.com/vitejs/vite' },
      action: { type: "string", enum: ["overview", "tree", "read", "search"], description: "Default: overview" },
      path: { type: "string", description: "tree: folder to list; read: file to read; search: only under this folder" },
      query: { type: "string", description: "search: text to find (case-insensitive)" },
      regex: { type: "boolean", description: "search: treat query as a regular expression" },
      depth: { type: "integer", description: "tree: how many levels to show (default 2)" },
      offset: { type: "integer", description: "read: first line (default 1)" },
      limit: { type: "integer", description: "read: number of lines" },
    },
    required: ["repo"],
  },
  async run(args, ctx) {
    const spec = parseRepo(String(args.repo ?? ""));
    if (!spec) return fail('repo should look like "owner/name" or a github.com URL.');
    let repo: Repo;
    try {
      repo = await load(spec.owner, spec.name, spec.ref, ctx.signal);
    } catch (e) {
      return fail((e as Error).message);
    }
    const path = String(args.path ?? spec.path ?? "");
    const action = String(args.action ?? (args.query ? "search" : path && spec.path ? "read" : "overview"));
    switch (action) {
      case "overview":
        return ok(overview(repo));
      case "tree":
        return ok(tree(repo, path, Number(args.depth) || 2));
      case "read": {
        if (!path) return fail("Give the path of the file to read.");
        const text = read(repo, path, Number(args.offset) || 1, Number(args.limit) || READ_LINES);
        if (text !== undefined) return ok(text);
        const entry = repo.entries.find((e) => e.path === path.replace(/^\/+/, ""));
        if (entry?.type === "dir") return ok(tree(repo, path, 1));
        if (entry) return fail(`${path} wasn't loaded (binary, generated or too large). ${repo.meta.url}/blob/${repo.ref}/${path}`);
        const near = repo.entries.filter((e) => e.type === "file" && e.path.endsWith(`/${path.split("/").pop()}`)).slice(0, 5);
        return fail(`No file ${path} in ${repo.owner}/${repo.name}.${near.length ? ` Did you mean: ${near.map((e) => e.path).join(", ")}?` : ""}`);
      }
      case "search":
        if (!args.query) return fail("Give a query to search for.");
        return ok(search(repo, String(args.query), path, args.regex === true));
      default:
        return fail("action must be overview, tree, read or search.");
    }
  },
};
