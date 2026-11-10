import http from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { htmlToMarkdown, isLocalAddress, makeWebTools } from "../src/tools/web.ts";
import type { PermissionRequest, ToolContext } from "../src/tools/types.ts";

const article = `<!doctype html><html><head><title>Readline docs</title></head><body>
<nav>Home | About | Login</nav>
<article><h1>Readline</h1><p>The readline module provides an interface for reading data from a Readable stream one line at a time. ${"It is useful for building interactive prompts. ".repeat(12)}</p>
<pre><code>const rl = readline.createInterface({ input });</code></pre><ul><li>question()</li><li>close()</li></ul></article>
<footer>Copyright</footer><script>track()</script></body></html>`;

let server: http.Server;
let base = "";
beforeAll(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname === "/doc") return res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(article);
    if (url.pathname === "/long") return res.writeHead(200, { "content-type": "text/plain" }).end("x".repeat(25_000) + "THE END");
    if (url.pathname === "/redirect") return res.writeHead(302, { location: "/doc" }).end();
    if (url.pathname === "/file.pdf") return res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF-1.4");
    if (url.pathname === "/search") {
      const q = url.searchParams.get("q");
      return res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          results: [
            { url: `${base}/doc`, title: "Readline docs", content: `About ${q}` },
            { url: `${base}/doc`, title: "Duplicate", content: "same page again" },
            { url: "https://example.org/x", title: "Elsewhere", content: "Another   result\n with spaces" },
          ],
        }),
      );
    }
    res.writeHead(404).end("nope");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

function ctx(answer: boolean): ToolContext & { asked: PermissionRequest[] } {
  const asked: PermissionRequest[] = [];
  return { cwd: "/", readFiles: new Map(), allowedRoots: [], asked, ask: async (r) => (asked.push(r), answer) };
}

describe("reading pages", () => {
  it("turns an article into Markdown without the page furniture", () => {
    const { title, text } = htmlToMarkdown(article, "https://x");
    expect(title).toBe("Readline docs");
    expect(text).toContain("The readline module provides an interface");
    expect(text).toContain("```\nconst rl = readline.createInterface({ input });\n```");
    expect(text).toContain("- question()");
    expect(text).not.toContain("track()");
    expect(text).not.toContain("Login");
  });

  it("asks before reading a local address, once per host, and refuses when declined", async () => {
    const [fetchTool] = makeWebTools({});
    const no = ctx(false);
    const declined = await fetchTool!.run({ url: `${base}/doc` }, no);
    expect(declined.isError).toBe(true);
    expect(no.asked[0]?.reason).toContain("local network");

    const yes = ctx(true);
    const tool = makeWebTools({})[0]!;
    const page = await tool.run({ url: `${base}/doc` }, yes);
    expect(page.content).toContain("# Readline");
    await tool.run({ url: `${base}/redirect` }, yes);
    expect(yes.asked).toHaveLength(1);
  });

  it("reads long pages in parts", async () => {
    const tool = makeWebTools({})[0]!;
    const c = ctx(true);
    const first = await tool.run({ url: `${base}/long` }, c);
    expect(first.content).toContain("more characters. Continue with web_fetch offset 20000");
    const second = await tool.run({ url: `${base}/long`, offset: 20000 }, c);
    expect(second.content).toContain("THE END");
    expect(second.content).not.toContain("more characters");
  });

  it("refuses files that aren't pages, and bad addresses", async () => {
    const tool = makeWebTools({})[0]!;
    expect((await tool.run({ url: `${base}/file.pdf` }, ctx(true))).content).toContain("application/pdf file, not a page");
    expect((await tool.run({ url: "file:///etc/passwd" }, ctx(true))).content).toContain("Only http and https");
    expect((await tool.run({ url: "not a url" }, ctx(true))).content).toContain("is not a web address");
  });
});

describe("web search", () => {
  it("lists results without duplicates, and only offers search when an engine is set", async () => {
    expect(makeWebTools({}).map((t) => t.name)).toEqual(["web_fetch"]);
    const [search] = makeWebTools({ searchUrl: base });
    const res = await search!.run({ query: "readline" }, ctx(true));
    expect(res.content).toContain(`1. Readline docs\n   ${base}/doc\n   About readline`);
    expect(res.content).toContain("2. Elsewhere\n   https://example.org/x\n   Another result with spaces");
    expect(res.content).not.toContain("Duplicate");
  });

  it("small models get excerpts, but never a permission question in the middle of a search", async () => {
    const [search] = makeWebTools({ searchUrl: base, autoRead: 3 });
    const c = ctx(true);
    const res = await search!.run({ query: "readline" }, c);
    expect(c.asked).toHaveLength(0); // the local result is simply not excerpted
    expect(res.content).not.toContain("Excerpt:");
  });

  it("explains an unreachable engine", async () => {
    const [search] = makeWebTools({ searchUrl: "http://127.0.0.1:1" });
    expect((await search!.run({ query: "x" }, ctx(true))).content).toContain("couldn't be reached");
  });
});

describe("isLocalAddress", () => {
  it.each(["localhost", "127.0.0.1", "10.1.2.3", "192.168.1.125", "172.20.0.1", "169.254.1.1", "::1", "[::1]", "fd00::1", "printer.local", "100.101.102.103"])("%s is local", async (h) => {
    expect(await isLocalAddress(h)).toBe(true);
  });
  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "2606:4700::1111"])("%s is not", async (h) => {
    expect(await isLocalAddress(h)).toBe(false);
  });
});
