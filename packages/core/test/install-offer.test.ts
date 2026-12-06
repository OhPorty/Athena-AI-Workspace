// A command that needs a toolchain the other computer doesn't have: Athena asks to install it.
import { describe, expect, it } from "vitest";
import { apiMismatchHint, missingProgram, pastTheFolder, refusedSomething, sandboxSetupNeeded, sandboxTip, remoteTools } from "../src/remote/tools.ts";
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
    expect(sandboxSetupNeeded("/usr/share/dotnet/sdk/11.0.100/Roslyn/Microsoft.CSharp.Core.targets(97,5): error : Failed to create CoreCLR, HRESULT: 0x8007000E")).toContain("/proc");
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

  it("tells the model when a command tried to install programs or reach past the folder, and when it didn't", async () => {
    const folder = "H:\\CLAUDE PROJ\\ATHENS\\OBS rust clone";
    expect(pastTheFolder("winget search \"Visual Studio Build Tools\" 2>&1 | head -5", "winget : The term 'winget' is not recognized", folder)).toBe("install");
    expect(pastTheFolder("H:\\dev\\rust\\cargo\\bin\\rustup.exe toolchain install stable-x86_64-pc-windows-gnu", "error: could not create temp file H:\\dev\\rust\\rustup\\tmp\\x: Access is denied. (os error 5)", folder)).toBe("install");
    expect(pastTheFolder('Get-ChildItem "H:\\" -Filter "cl.exe" -Recurse', "Get-ChildItem : Access is denied", folder)).toBe("outside");
    expect(pastTheFolder('Get-ChildItem "C:\\Users\\spong\\" -Recurse', "Get-ChildItem : Access is denied", folder)).toBe("outside");
    // Inside the folder (by its own path or its drive letter), or not refused: nothing to say.
    expect(pastTheFolder('Remove-Item "H:\\CLAUDE PROJ\\ATHENS\\OBS rust clone\\target\\x.exe"', "Access is denied", folder)).toBeUndefined();
    expect(pastTheFolder("Remove-Item Z:\\target\\debug\\app.exe", "Access is denied", folder)).toBeUndefined();
    expect(pastTheFolder('Get-ChildItem "C:\\Program Files\\x"', "(no output)", folder)).toBeUndefined();
    expect(pastTheFolder("cargo check", "error[E0425]: cannot find value", folder)).toBeUndefined();

    const host = pc(undefined).host;
    host.info.folder = folder;
    const fake = { ...host, async request<T>(op: string): Promise<T> {
      if (op === "exec") return { code: 1, timedOut: false, output: "choco : The term 'choco' is not recognized as the name of a cmdlet" } as T;
      throw new Error(op);
    } };
    const r = await remoteTools(fake).find((t) => t.name === "bash")!.run({ command: "choco --version" }, ctxAnswering(true, []));
    expect(r.isError).toBe(true);
    expect(r.content).toContain("Installing or changing programs isn't possible from here");
    expect(r.content).toContain("tell the person what and how");
  });

  it("gives the way that works for known sandbox failures", () => {
    const venv = "Error: Command '['C:\\\\x\\\\.venv\\\\Scripts\\\\python.exe', '-m', 'ensurepip', '--upgrade', '--default-pip']' returned non-zero exit status 1.";
    expect(sandboxTip("python -m venv .venv", venv)).toContain("--without-pip");
    expect(sandboxTip("python -m venv --without-pip .venv", venv)).toBeUndefined();
    expect(sandboxTip("git commit -m x", "error: cannot spawn .git/hooks/pre-commit: exit -1073741502 (sh)")).toContain("MSYS");
    expect(sandboxTip("cargo build", "error[E0425]: cannot find value")).toBeUndefined();
  });

  it("says a program is installed but out of reach, and that an unexplained refusal may be the sandbox", async () => {
    const run = async (output: string, info: Record<string, unknown> = {}) => {
      const host = pc(["rust"]).host;
      Object.assign(host.info, info);
      const fake = { ...host, async request<T>(op: string): Promise<T> {
        if (op === "exec") return { code: 1, timedOut: false, output } as T;
        throw new Error(op);
      } };
      return remoteTools(fake).find((t) => t.name === "bash")!.run({ command: "npm install" }, ctxAnswering(false, []));
    };
    const npm = await run("npm : The term 'npm' is not recognized as the name of a cmdlet, function, script file, or operable program.", { unreachable: { npm: "C:\\Program Files\\nodejs" } });
    expect(npm.content).toContain("npm is installed on PORTYPC (in C:\\Program Files\\nodejs), but commands here can't reach it");
    const refused = await run("Error: EACCES: permission denied, open 'C:\\Users\\spong\\.npmrc'");
    expect(refused.content).toContain("Something was refused here");
    expect(refusedSomething("error[E0425]: cannot find value `x`")).toBe(false);
    expect(refusedSomething("Unhandled exception. System.Security.SecurityException: Requested registry access is not allowed.")).toBe(true);
  });

  it("asks the person before a path outside the folder is opened, and only then calls the connector", async () => {
    const calls: string[] = [];
    const host = pc(undefined).host;
    host.info.canAllow = true;
    const fake = { ...host, async request<T>(op: string, args: Record<string, unknown>): Promise<T> {
      calls.push(`${op} ${args.path ?? ""}`);
      if (op === "allow") return { allowed: String(args.path) } as T;
      throw new Error(op);
    } };
    const tool = remoteTools(fake).find((t) => t.name === "request_access")!;
    const asked: PermissionRequest[] = [];
    const no = await tool.run({ path: "C:\\ProgramData\\SomeTool", reason: "Its license file." }, ctxAnswering(false, asked));
    expect(no.content).toContain("said no");
    expect(calls).toEqual([]);
    const yes = await tool.run({ path: "C:\\ProgramData\\SomeTool", reason: "Its license file." }, ctxAnswering(true, asked));
    expect(asked[1]).toMatchObject({ tool: "access", summary: "Let commands in this folder on PORTYPC read C:\\ProgramData\\SomeTool?" });
    expect(calls).toEqual(["allow C:\\ProgramData\\SomeTool"]);
    expect(yes.content).toContain("may now read");
    // An older connector, which can't: no such tool.
    expect(remoteTools(pc(undefined).host).some((t) => t.name === "request_access")).toBe(false);
  });

  it("points a build that failed on a dependency's API at that version's downloaded source", async () => {
    const build = "error[E0599]: no method named `DuplicateOutput` found for reference `&IDXGIOutput` in the current scope\nerror[E0107]: type alias takes 1 generic argument but 2 generic arguments were supplied\nerror: could not compile `obs-rust-engine`";
    expect(apiMismatchHint(build, true)).toContain("$env:CARGO_HOME\\registry\\src");
    expect(apiMismatchHint(build, false)).toContain("$CARGO_HOME/registry/src");
    expect(apiMismatchHint("error[E0382]: borrow of moved value: `x`", true)).toBeUndefined();
    const host = pc(["rust"]).host;
    const fake = { ...host, async request<T>(op: string): Promise<T> {
      if (op === "exec") return { code: 101, timedOut: false, output: build } as T;
      throw new Error(op);
    } };
    const bash = remoteTools(fake).find((t) => t.name === "bash")!;
    expect(bash.description).toContain("$env:CARGO_HOME");
    const r = await bash.run({ command: "cargo check" }, ctxAnswering(true, []));
    expect(r.content).toContain("search its source there");
  });

  it("names the project's dependency cache by its real path when the connector says it, with the facts to use it", () => {
    const build = "error[E0599]: no method named `DuplicateOutput` found for reference `&IDXGIOutput` in the current scope";
    const cache = "C:\\Users\\spong\\AppData\\Local\\athena-connect\\cache\\1a2b3c";
    const hint = apiMismatchHint(build, true, cache)!;
    expect(hint).toContain(`${cache}\\cargo\\registry\\src`);
    expect(hint).toContain("already set to it for every command");
    const host = pc(["rust"]).host;
    host.info.cache = cache;
    const bash = remoteTools(host).find((t) => t.name === "bash")!;
    expect(bash.description).toContain(`${cache}\\cargo\\registry\\src`);
  });

  it("when a port is taken, names the background servers started earlier that are still running", async () => {
    const host = pc(["node"]).host;
    let n = 0;
    const fake = { ...host, async request<T>(op: string): Promise<T> {
      if (op === "exec_start") return { job: `job${n++}`, output: n === 1 ? "listening on 5173" : "Error: listen EADDRINUSE: address already in use :::5173" } as T;
      if (op === "exec") return { code: 1, timedOut: false, output: "Error: listen EADDRINUSE: address already in use :::5173" } as T;
      if (op === "exec_output") return { output: "", running: true, code: null } as T;
      if (op === "exec_kill") return { stopped: true } as T;
      throw new Error(op);
    } };
    const tools = remoteTools(fake);
    const bash = tools.find((t) => t.name === "bash")!;
    const first = await bash.run({ command: "npm run dev", background: true }, ctxAnswering(true, []));
    expect(first.content).not.toContain("port is taken");
    const second = await bash.run({ command: "npm run dev", background: true }, ctxAnswering(true, []));
    expect(second.content).toContain("job0 (npm run dev)");
    const fg = await bash.run({ command: "node server.js" }, ctxAnswering(true, []));
    expect(fg.content).toContain("Background commands started earlier are still running: job0 (npm run dev)");
    const list = await tools.find((t) => t.name === "bash_output")!.run({}, ctxAnswering(true, []));
    expect(list.content).toContain("job0 (npm run dev)");
    await tools.find((t) => t.name === "kill_shell")!.run({ id: "job0" }, ctxAnswering(true, []));
    await tools.find((t) => t.name === "kill_shell")!.run({ id: "job1" }, ctxAnswering(true, []));
    const after = await bash.run({ command: "node server.js" }, ctxAnswering(true, []));
    expect(after.content).not.toContain("port is taken");
  });
});

