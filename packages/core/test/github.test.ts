import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.GH_TOKEN = "test-token";
const { githubRepoTool, parseRepo } = await import("../src/tools/github.ts");

/** A minimal ustar archive, the way GitHub packs one (everything under a top folder). */
function tarball(files: Record<string, string | Buffer>): Buffer {
  const blocks: Buffer[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const h = Buffer.alloc(512);
    h.write(`o-r-abc123/${name}`, 0);
    h.write("0000644\0", 100);
    h.write(`${data.length.toString(8).padStart(11, "0")}\0`, 124);
    h.write("0", 156);
    h.write("ustar\0", 257);
    h.write("        ", 148);
    let sum = 0;
    for (const b of h) sum += b;
    h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(h, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

afterEach(() => vi.unstubAllGlobals());

describe("github_repo", () => {
  it("reads repo specs", () => {
    expect(parseRepo("a/b")).toEqual({ owner: "a", name: "b", ref: undefined });
    expect(parseRepo("a/b@v2")).toMatchObject({ ref: "v2" });
    expect(parseRepo("https://github.com/a/b/blob/dev/src/x.ts")).toEqual({ owner: "a", name: "b", ref: "dev", path: "src/x.ts" });
    expect(parseRepo("not a repo")).toBeUndefined();
  });

  it("downloads once, then lists, reads and searches from memory", async () => {
    const tgz = tarball({ "README.md": "# Demo\nHello", "src/main.ts": "export const answer = 42;\nconsole.log(answer);\n", "logo.png": Buffer.from([137, 80, 0, 0]) });
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        seen.push(url);
        expect((init?.headers as Record<string, string>).authorization).toBe("Bearer test-token");
        if (url.endsWith("/repos/o/r")) return Response.json({ default_branch: "main", full_name: "o/r", html_url: "https://github.com/o/r", description: "Demo" });
        if (url.includes("/git/trees/")) {
          return Response.json({ truncated: false, tree: [{ path: "README.md", type: "blob", size: 12 }, { path: "src", type: "tree" }, { path: "src/main.ts", type: "blob", size: 46 }, { path: "logo.png", type: "blob", size: 4 }] });
        }
        if (url.includes("/tarball/")) return new Response(new Uint8Array(tgz));
        return new Response("", { status: 404 });
      }),
    );
    const ctx = { cwd: "/", readFiles: new Map(), allowedRoots: [], ask: async () => true };
    const o = await githubRepoTool.run({ repo: "o/r" }, ctx);
    expect(o.content).toContain("o/r @ main");
    expect(o.content).toContain("2 of 3 files loaded");
    expect(o.content).toContain("1 binary");
    expect(o.content).toContain("# Demo");
    const s = await githubRepoTool.run({ repo: "o/r", query: "answer" }, ctx);
    expect(s.content).toContain("src/main.ts:1: export const answer = 42;");
    const r = await githubRepoTool.run({ repo: "o/r", action: "read", path: "src/main.ts", offset: 2 }, ctx);
    expect(r.content).toContain("2\tconsole.log(answer);");
    const missing = await githubRepoTool.run({ repo: "o/r", action: "read", path: "main.ts" }, ctx);
    expect(missing.content).toContain("Did you mean: src/main.ts");
    expect(seen.filter((u) => u.includes("/tarball/"))).toHaveLength(1);
  });
});

describe("untar", () => {
  it("stops quietly at the download limit, keeping what arrived", async () => {
    const { untar } = await import("../src/tools/github.ts");
    const { randomBytes } = await import("node:crypto");
    const { gzipSync } = await import("node:zlib");
    // A tarball of one 1 MB file that doesn't compress, so it's well over a 64 KB limit.
    const header = Buffer.alloc(512);
    header.write("top/big.bin", 0);
    header.write("0000644\0", 100);
    header.write(`${(1 << 20).toString(8).padStart(11, "0")}\0`, 124);
    header.write("0", 156);
    const tgz = gzipSync(Buffer.concat([header, randomBytes(1 << 20), Buffer.alloc(1024)]));
    const seen: string[] = [];
    const complete = await untar(new Blob([new Uint8Array(tgz)]).stream(), (f) => seen.push(f.path), 64 * 1024);
    expect(complete).toBe(false);
    expect(seen).toEqual([]);
  });
});
