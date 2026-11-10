// Web search and page reading.
//
// Search goes to a SearXNG-compatible engine (SearXNG, degoog) set in config.
// For small models, the top pages are read straight away and short excerpts
// come back with the results: deciding which link to open is where small
// models dither, so the harness does that part.
//
// Reading a page turns it into clean Markdown (Readability, the engine behind
// Firefox's reader view). Addresses on this computer or the local network ask
// first, on every hop of a redirect, so a model can't quietly reach local
// services.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import TurndownService from "turndown";
import { fail, ok, type Tool, type ToolContext } from "./types.ts";

const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Athena";
const MAX_BYTES = 5 * 1024 * 1024;
const PAGE_CHARS = 20_000;
const TIMEOUT_MS = 20_000;

export interface WebOptions {
  /** SearXNG-compatible base URL, e.g. http://192.168.1.125:4444/api. Without it there is no web_search. */
  searchUrl?: string;
  /** How many top results to read and excerpt along with the search (small models). Default 0. */
  autoRead?: number;
}

// ---------- local-address check ----------

function privateV4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number) as [number, number];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}
function privateV6(ip: string): boolean {
  const l = ip.toLowerCase();
  if (l === "::1" || l === "::") return true;
  if (l.startsWith("fc") || l.startsWith("fd") || l.startsWith("fe8") || l.startsWith("fe9") || l.startsWith("fea") || l.startsWith("feb")) return true;
  const mapped = l.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  return mapped ? privateV4(mapped[1]!) : false;
}

/** True when a host is this computer or on the local network. */
export async function isLocalAddress(host: string): Promise<boolean> {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".internal")) return true;
  const kind = isIP(h);
  if (kind === 4) return privateV4(h);
  if (kind === 6) return privateV6(h);
  try {
    const addrs = await lookup(h, { all: true });
    return addrs.some((a) => (a.family === 4 ? privateV4(a.address) : privateV6(a.address)));
  } catch {
    return false; // the fetch itself will report that the name doesn't resolve
  }
}

// ---------- fetching ----------

interface Page {
  url: string;
  title?: string;
  text: string;
}

async function readCapped(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel();
      throw new Error("the page is larger than 5 MB");
    }
    chunks.push(value);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

const turndown = new TurndownService({ headingStyle: "atx", codeBlockStyle: "fenced", bulletListMarker: "-" });
turndown.remove(["script", "style", "noscript", "iframe", "svg", "form"] as never);

export function htmlToMarkdown(html: string, url: string): { title?: string; text: string } {
  const { document } = parseHTML(html);
  const title = document.title?.trim() || undefined;
  try {
    const article = new Readability(document as unknown as Document, { charThreshold: 200 }).parse();
    if (article?.content && (article.textContent ?? "").trim().length > 200) {
      return { title: article.title || title, text: tidy(turndown.turndown(article.content)) };
    }
  } catch {
    /* fall back to the whole body */
  }
  const { document: whole } = parseHTML(html);
  for (const el of whole.querySelectorAll("script, style, noscript, nav, footer, header, svg, form")) el.remove();
  const body = whole.querySelector("body")?.innerHTML ?? html;
  return { title, text: tidy(turndown.turndown(body)) || `(no readable text found at ${url})` };
}

function tidy(md: string): string {
  return md
    .replace(/\[#\]\(#[^)]*\)/g, "") // "[#](#section)" anchor links are noise
    .replace(/^(\s*)([-*]|\d+\.) {2,}/gm, "$1$2 ") // "-   item" -> "- item"
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Fetch a page as readable text, checking every redirect hop. `ask` is only consulted for local addresses. */
export async function fetchPage(url: string, ctx: Pick<ToolContext, "ask" | "signal">, allowLocal: Set<string>, askForLocal = true): Promise<Page> {
  let current = url;
  for (let hop = 0; hop < 6; hop++) {
    let u: URL;
    try {
      u = new URL(current);
    } catch {
      throw new Error(`"${current}" is not a web address.`);
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("Only http and https addresses can be read.");
    if (!allowLocal.has(u.host) && (await isLocalAddress(u.hostname))) {
      if (!askForLocal) throw new Error("local address");
      const allowed = await ctx.ask({ tool: "web_fetch", summary: `Read ${u.origin}${u.pathname}`, reason: "This address is on this computer or your local network." });
      if (!allowed) throw new Error(`The person declined reading ${u.host}, which is on this computer or the local network.`);
      allowLocal.add(u.host);
    }
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS);
    const res = await fetch(u, { redirect: "manual", signal, headers: { "user-agent": USER_AGENT, accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5" } });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      current = new URL(res.headers.get("location")!, u).toString();
      continue;
    }
    if (!res.ok) throw new Error(`${u.host} answered ${res.status} ${res.statusText}.`);
    const type = (res.headers.get("content-type") ?? "").toLowerCase();
    if (type.includes("html") || type === "") {
      const { title, text } = htmlToMarkdown(await readCapped(res), u.toString());
      return { url: u.toString(), title, text };
    }
    if (/^text\/|json|xml|javascript|yaml|markdown/.test(type)) return { url: u.toString(), text: (await readCapped(res)).trim() };
    await res.body?.cancel();
    throw new Error(`This is a ${type.split(";")[0]} file, not a page. web_fetch reads web pages and text.`);
  }
  throw new Error("Too many redirects.");
}

// ---------- tools ----------

export function makeWebTools(opts: WebOptions): Tool[] {
  // Pages read this session, so continuing a long page doesn't fetch it again.
  const cache = new Map<string, Page>();
  const allowLocal = new Set<string>();

  const webFetch: Tool = {
    name: "web_fetch",
    description:
      "Read a web page and get its main text as Markdown (or the raw text of a text/JSON file). Long pages come in parts: pass offset to continue where the last part ended. Addresses on this computer or the local network ask the person first.",
    readOnly: true,
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "The full address, starting with http:// or https://" },
        offset: { type: "integer", description: "Character to start from, for the next part of a long page" },
      },
      required: ["url"],
    },
    async run(args, ctx) {
      const url = String(args.url ?? "").trim();
      const offset = Math.max(0, Number(args.offset ?? 0));
      let page = cache.get(url);
      if (!page) {
        try {
          page = await fetchPage(url, ctx, allowLocal);
        } catch (err) {
          const e = err as Error & { cause?: { code?: string } };
          if (e.cause?.code === "ENOTFOUND") return fail(`There is no website at ${safeHost(url)}. Use an address from a search result or one you were given.`);
          return fail(`Couldn't read ${url}: ${e.message}`);
        }
        cache.set(url, page);
        if (cache.size > 30) cache.delete(cache.keys().next().value!);
      }
      const part = page.text.slice(offset, offset + PAGE_CHARS);
      if (!part && offset > 0) return ok(`That's past the end of the page (${page.text.length} characters).`);
      const end = offset + part.length;
      const more = end < page.text.length ? `\n\n[${page.text.length - end} more characters. Continue with web_fetch offset ${end}.]` : "";
      const where = `${page.url}${offset ? ` (from character ${offset})` : ""}`;
      const head = page.title ? `# ${page.title}\n${where}\n\n` : `${where}\n\n`;
      return ok(head + part + more);
    },
  };

  if (!opts.searchUrl) return [webFetch];
  const searchUrl = opts.searchUrl.replace(/\/$/, "");

  const webSearch: Tool = {
    name: "web_search",
    description: `Search the web. Returns the top results with their addresses and a snippet${opts.autoRead ? ", plus a short excerpt from the top pages" : ""}. Read a result in full with web_fetch.`,
    readOnly: true,
    parameters: {
      type: "object",
      properties: { query: { type: "string", description: "What to search for" } },
      required: ["query"],
    },
    async run(args, ctx) {
      const query = String(args.query ?? "").trim();
      if (!query) return fail("query is empty.");
      let results: { url: string; title?: string; content?: string }[];
      try {
        const res = await fetch(`${searchUrl}/search?${new URLSearchParams({ q: query, format: "json" })}`, {
          signal: ctx.signal ? AbortSignal.any([ctx.signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!res.ok) return fail(`The search engine answered ${res.status}. Try again, or read a page you already know with web_fetch.`);
        results = ((await res.json()) as { results?: typeof results }).results ?? [];
      } catch (err) {
        return fail(`The search engine (${searchUrl}) couldn't be reached: ${(err as Error).message}`);
      }
      const seen = new Set<string>();
      const top = results.filter((r) => r.url && !seen.has(r.url) && seen.add(r.url)).slice(0, 8);
      if (!top.length) return ok(`No results for "${query}". Try different words.`);

      const excerpts = new Map<string, string>();
      if (opts.autoRead) {
        await Promise.all(
          top.slice(0, opts.autoRead).map(async (r) => {
            try {
              // Never ask the person in the middle of a search: local results are simply not excerpted.
              const page = await fetchPage(r.url, ctx, allowLocal, false);
              cache.set(page.url, page);
              excerpts.set(r.url, page.text.slice(0, 1500).trim());
            } catch {
              /* a page that won't load just has no excerpt */
            }
          }),
        );
      }
      const lines = top.map((r, i) => {
        const ex = excerpts.get(r.url);
        return [`${i + 1}. ${r.title?.trim() || r.url}`, `   ${r.url}`, r.content ? `   ${r.content.replace(/\s+/g, " ").trim().slice(0, 300)}` : "", ex ? `   Excerpt:\n${indent(ex)}` : ""]
          .filter(Boolean)
          .join("\n");
      });
      return ok(`Results for "${query}":\n\n${lines.join("\n\n")}`);
    },
  };
  return [webSearch, webFetch];
}

function indent(s: string): string {
  return s
    .split("\n")
    .map((l) => `      ${l}`)
    .join("\n");
}

function safeHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
