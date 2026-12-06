import { mkdtempSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { MachineInfo, RemoteHost } from "../src/remote/host.ts";
import { remoteTools } from "../src/remote/tools.ts";
import { createAgent } from "../src/session.ts";
import type { ChatRequest, Provider, StreamEvent } from "../src/providers/types.ts";

/** A stand-in connector: an in-memory folder, refusing paths that leave it. */
function fakeHost(info: Partial<MachineInfo> = {}) {
  const files = new Map<string, { text: string; mtime: number }>([["src/app.py", { text: "print('hi')\n", mtime: 1 }], ["ATHENA.md", { text: "Use tabs.", mtime: 1 }]]);
  const calls: string[] = [];
  let clock = 10;
  const norm = (p: string) => {
    if (p.startsWith("/") || p.includes("..")) throw new Error("that path is outside the folder Athena was given access to");
    return p.replace(/^\.\//, "");
  };
  const host: RemoteHost = {
    connected: true,
    info: { machine: "work-pc", os: "linux", shell: "bash", folder: "/home/sam/app", commands: true, version: "0.1.0", ...info },
    async request<T>(op: string, args: Record<string, unknown>): Promise<T> {
      calls.push(`${op} ${String(args.path ?? args.command ?? args.pattern ?? "")}`);
      const p = args.path ? norm(String(args.path)) : "";
      switch (op) {
        case "read": {
          const f = files.get(p);
          if (!f) throw new Error(`No file at ${p}.`);
          return { path: p, text: f.text, binary: false, size: f.text.length, mtime: f.mtime } as T;
        }
        case "stat": {
          const f = files.get(p);
          return { path: p, exists: !!f, dir: false, size: f?.text.length ?? 0, mtime: f?.mtime ?? 0 } as T;
        }
        case "write":
          files.set(p, { text: String(args.text), mtime: ++clock });
          return { path: p, mtime: clock } as T;
        case "exec":
          return { code: 0, output: `ran: ${args.command}`, timedOut: false } as T;
        default:
          throw new Error(`unknown op ${op}`);
      }
    },
  };
  return { host, files, calls };
}

const call = (id: string, name: string, args: Record<string, unknown>): StreamEvent => ({ type: "tool_call", call: { id, name, args } });

describe("a folder on another computer", () => {
  it("leaves out the prefix of read when a model copies it into an edit or a rewrite", async () => {
    const { host, files } = fakeHost();
    files.set("a.py", { text: "def f():\n    return 1\n", mtime: 1 });
    const ctx = { cwd: "/", readFiles: new Map<string, number>(), allowedRoots: [], ask: async () => true };
    const tool = (name: string) => remoteTools(host).find((t) => t.name === name)!;
    await tool("read").run({ path: "a.py" }, ctx);
    expect((await tool("edit").run({ path: "a.py", old_text: "2\t    return 1", new_text: "2\t    return 2" }, ctx)).content).toContain("left out");
    expect(files.get("a.py")!.text).toBe("def f():\n    return 2\n");
    expect((await tool("write").run({ path: "a.py", content: "\tdef f():\n\t    return 2\n\n\tprint(f())\n" }, ctx)).content).toContain("left out");
    expect(files.get("a.py")!.text).toBe("def f():\n    return 2\n\nprint(f())\n");
  });

  it("gets the remote file and command tools, nothing that touches this computer's disk, and its ATHENA.md", async () => {
    const { host, files, calls } = fakeHost();
    const seen: ChatRequest[] = [];
    const rounds: StreamEvent[][] = [
      [call("1", "read", { path: "src/app.py" }), { type: "done", stopReason: "tool_calls" }],
      [call("2", "edit", { path: "src/app.py", old_text: "hi", new_text: "hello" }), { type: "done", stopReason: "tool_calls" }],
      [call("3", "read", { path: "../../etc/passwd" }), { type: "done", stopReason: "tool_calls" }],
      [call("4", "bash", { command: "pytest -q" }), { type: "done", stopReason: "tool_calls" }],
      [{ type: "text", text: "Done." }, { type: "done", stopReason: "end" }],
    ];
    const provider: Provider = {
      id: "fake",
      async *chat(req) {
        seen.push(req);
        for (const ev of rounds.shift() ?? []) yield ev;
      },
      async listModels() {
        return [];
      },
    };
    const dir = mkdtempSync(path.join(os.tmpdir(), "athena-remote-"));
    const s = await createAgent({
      model: "ollama:mid-12b", provider, cwd: "remote:work-pc:/home/sam/app", remote: host, mode: "full-auto", ask: async () => true, dbPath: path.join(dir, "a.db"),
      config: { providers: { ollama: { type: "ollama" } } },
    });
    const results: string[] = [];
    for await (const e of s.agent.run("Say hello instead of hi")) if (e.type === "tool_end") results.push(`${e.result.isError ? "ERR" : "ok"} ${e.result.content.split("\n")[0]}`);

    const tools = seen[0]!.tools!.map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["read", "write", "edit", "glob", "grep", "bash", "bash_output", "kill_shell", "todo", "recall"]));
    for (const local of ["make_file", "page", "task", "code", "rename"]) expect(tools).not.toContain(local);
    const system = seen[0]!.messages[0]!.content;
    expect(system).toContain("a folder on another computer, work-pc (linux)");
    expect(system).toContain("The folder is /home/sam/app.");
    expect(system).toContain("Use tabs.");
    expect(files.get("src/app.py")!.text).toBe("print('hello')\n");
    expect(results).toEqual(["ok 1\tprint('hi')", "ok Edited src/app.py.", "ERR that path is outside the folder Athena was given access to", "ok ran: pytest -q"]);
    expect(calls).toContain("exec pytest -q");
    // Nothing was written to this computer under the conversation's name.
    expect(readdirSync(dir)).toEqual(expect.not.arrayContaining(["src"]));
  });

  it("offers no commands where the connector can't confine them", async () => {
    const { host } = fakeHost({ commands: false, commandsOff: "Windows confinement isn't built yet" });
    const seen: ChatRequest[] = [];
    const provider: Provider = {
      id: "fake",
      async *chat(req) {
        seen.push(req);
        yield { type: "text", text: "ok" };
        yield { type: "done", stopReason: "end" };
      },
      async listModels() {
        return [];
      },
    };
    const dir = mkdtempSync(path.join(os.tmpdir(), "athena-remote-"));
    const s = await createAgent({ model: "ollama:mid-12b", provider, cwd: "remote:pc:C:\\code", remote: host, ask: async () => true, dbPath: path.join(dir, "a.db"), config: { providers: { ollama: { type: "ollama" } } } });
    for await (const _ of s.agent.run("hi"));
    expect(seen[0]!.tools!.map((t) => t.name)).not.toContain("bash");
    expect(seen[0]!.messages[0]!.content).toContain("not available on that computer (Windows confinement isn't built yet)");
  });

  it("takes paths that name the folder in full, or nothing, as paths inside it", async () => {
    const { host, calls } = fakeHost({ os: "windows", folder: "H:\\CLAUDE PROJ\\ATHENS\\Discord", machine: "PORTYPC" });
    const { remoteTools } = await import("../src/remote/tools.ts");
    const tools = new Map(remoteTools(host).map((t) => [t.name, t]));
    const ctx = { readFiles: new Map(), ask: async () => true } as unknown as Parameters<NonNullable<ReturnType<typeof tools.get>>["run"]>[1];
    const read = (p: unknown) => tools.get("read")!.run({ path: p }, ctx);
    // The folder's full name in another case and with forward slashes, the folder with "on PORTYPC" after it, and the folder itself.
    expect((await read("h:/claude proj/athens/discord/src/app.py")).content).toContain("print('hi')");
    expect((await read("H:\\CLAUDE PROJ\\ATHENS\\Discord on PORTYPC\\src\\app.py")).isError).toBe(true); // not a real path: still refused
    await tools.get("glob")!.run({ pattern: "*", path: "" }, ctx).catch(() => undefined);
    await tools.get("glob")!.run({ pattern: "*", path: "H:\\CLAUDE PROJ\\ATHENS\\Discord on PORTYPC" }, ctx).catch(() => undefined);
    expect(calls).toContain("read src/app.py");
    expect(calls.filter((c) => c === "glob .")).toHaveLength(2);
    // A leading cd into the folder itself is dropped (commands start there); a cd elsewhere is left to the connector.
    const bash = tools.get("bash")!;
    await bash.run({ command: 'cd "H:\\CLAUDE PROJ\\ATHENS\\Discord" && cargo build' }, ctx);
    await bash.run({ command: "cd 'H:\\\\CLAUDE PROJ\\\\ATHENS\\\\Discord'; cargo test" }, ctx);
    await bash.run({ command: "cd src && ls" }, ctx);
    expect(calls).toContain("exec cargo build");
    expect(calls).toContain("exec cargo test");
    expect(calls).toContain("exec cd src && ls");
    expect((await bash.run({ command: "cd ." }, ctx)).content).toContain("already run in the folder");
    // Anything else goes to the connector as written, which refuses it.
    expect((await read("C:\\Users\\sam\\.ssh\\id_ed25519")).isError).toBe(true);
  });
});
