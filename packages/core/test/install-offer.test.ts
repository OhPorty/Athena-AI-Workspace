// A command that needs a toolchain the other computer doesn't have: Athena asks to install it.
import { describe, expect, it } from "vitest";
import { missingProgram, sandboxSetupNeeded, remoteTools } from "../src/remote/tools.ts";
import type { RemoteHost } from "../src/remote/host.ts";
import type { PermissionRequest, ToolContext } from "../src/tools/types.ts";

function pc(installable?: string[], present?: Record<string, string>) {
  let installed = false;
  const calls: string[] = [];
  const host: RemoteHost = {
    connected: true,
    info: { machine: "PORTYPC", os: "windows", shell: "powershell", folder: "H:\\proj", commands: true, version: "0.2.2", installable, installed: present },
    async request<T>(op: string, args: Record<string, unknown>): Promise<T> {
      calls.push(op === "install" ? `install ${args.toolchain}` : `${op} ${args.command}`);
      if (op === "install") {
        installed = true;
        return { installed: "cargo 1.95.0", output: "" } as T;
      }
      if (op === "exec") {
        if (String(args.command).startsWith("cargo") && !installed) {
          return { code: 1, timedOut: false, output: "cargo : The term 'cargo' is not recognized as the name of a cmdlet, function, script file, or operable program." } as T;
        }
        return { code: 0, timedOut: false, output: "Finished dev profile" } as T;
      }
      throw new Error(`unexpected ${op}`);
    },
  };
  return { host, calls };
}

const ctxAnswering = (answer: boolean, asked: PermissionRequest[]) => ({ readFiles: new Map(), ask: async (r: PermissionRequest) => (asked.push(r), answer) }) as unknown as ToolContext;

describe("installing what a command needs", () => {
  it("knows each shell's way of saying a program is missing", () => {
    expect(missingProgram("cargo : The term 'cargo' is not recognized as the name of a cmdlet, function")).toBe("cargo");
    expect(missingProgram("'npm' is not recognized as an internal or external command,")).toBe("npm");
    expect(missingProgram("bash: line 1: rustc: command not found")).toBe("rustc");
    expect(missingProgram("zsh: command not found: python3")).toBe("python3");
    expect(missingProgram("error[E0425]: cannot find value `x`")).toBeUndefined();
  });

  it("asks, installs on yes, and runs the command again", async () => {
    const { host, calls } = pc(["rust"]);
    const asked: PermissionRequest[] = [];
    const bash = remoteTools(host).find((t) => t.name === "bash")!;
    const r = await bash.run({ command: "cargo build" }, ctxAnswering(true, asked));
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ tool: "install", summary: "Install Rust (rustup, cargo, rustc) on PORTYPC?", expiresInMs: 120000 });
    expect(calls).toEqual(["exec cargo build", "install rust", "exec cargo build"]);
    expect(r.isError).toBeFalsy();
    expect(r.content).toContain("it's installed now (cargo 1.95.0)");
    expect(r.content).toContain("Finished dev profile");
  });

  it("on no (or no answer) carries on without it, and doesn't ask again in this conversation", async () => {
    const { host, calls } = pc(["rust"]);
    const asked: PermissionRequest[] = [];
    const bash = remoteTools(host).find((t) => t.name === "bash")!;
    const ctx = ctxAnswering(false, asked);
    const r = await bash.run({ command: "cargo build" }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("chose not to install Rust");
    expect(r.content).toContain("Don't try to install it yourself");
    await bash.run({ command: "cargo test" }, ctx);
    expect(asked).toHaveLength(1);
    expect(calls).not.toContain("install rust");
  });

  it("doesn't offer what the connector can't install, or for programs it doesn't know", async () => {
    const asked: PermissionRequest[] = [];
    const old = remoteTools(pc(undefined).host).find((t) => t.name === "bash")!; // an older connector
    await old.run({ command: "cargo build" }, ctxAnswering(true, asked));
    const unknown = remoteTools(pc(["rust"]).host).find((t) => t.name === "bash")!;
    await unknown.run({ command: "ffmpeg -version" }, ctxAnswering(true, asked));
    expect(asked).toHaveLength(0);
  });

  it("doesn't offer to install what's installed there but out of the sandbox's reach, and says so", async () => {
    const { host, calls } = pc(["rust"], { rust: "H:\\dev\\rust\\cargo\\bin" });
    const asked: PermissionRequest[] = [];
    const bash = remoteTools(host).find((t) => t.name === "bash")!;
    const r = await bash.run({ command: "cargo build" }, ctxAnswering(true, asked));
    expect(asked).toHaveLength(0);
    expect(calls).toEqual(["exec cargo build"]);
    expect(r.isError).toBe(true);
    expect(r.content).toContain("Rust (rustup, cargo, rustc) is installed on PORTYPC (in H:\\dev\\rust\\cargo\\bin)");
    expect(r.content).not.toContain("isn't installed");
  });

  it("recognises a program the sandbox wouldn't let open NUL, and says what fixes it", async () => {
    expect(sandboxSetupNeeded("error: could not execute process `rustc -vV` (never executed)\n\nCaused by:\n  failed to open NUL device for child stdin: Access is denied. (os error 5)")).toBeTruthy();
    expect(sandboxSetupNeeded("PermissionError: [Errno 13] Permission denied: 'nul'")).toBeTruthy();
    expect(sandboxSetupNeeded("fatal: could not open '/dev/null' for reading: Permission denied")).toBeTruthy();
    expect(sandboxSetupNeeded("error: Access is denied. (os error 5) writing target/debug/app.exe")).toBeUndefined();
    expect(sandboxSetupNeeded("Caused by:\n  Access is denied. (os error 5) while canonicalizing C:\\Users\\spong\\AppData\\Local\\Temp\\x\\cargo\\registry\\src\\egui-0.38.0")).toContain("drive letter");
    expect(sandboxSetupNeeded("warn: could not canonicalize path Y:\\\nerror: failed to select a version for `winit`")).toBeUndefined();
    const host = pc(["rust"]).host;
    const fake = { ...host, async request<T>(op: string): Promise<T> {
      if (op === "exec") return { code: 101, timedOut: false, output: "failed to open NUL device for child stdin: Access is denied. (os error 5)" } as T;
      throw new Error(op);
    } };
    const asked: PermissionRequest[] = [];
    const r = await remoteTools(fake).find((t) => t.name === "bash")!.run({ command: "cargo build" }, ctxAnswering(true, asked));
    expect(r.isError).toBe(true);
    expect(r.content).toContain('running "athena-connect setup" on PORTYPC');
    expect(asked).toHaveLength(0);
  });
});
