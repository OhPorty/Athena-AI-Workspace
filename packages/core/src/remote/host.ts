// A folder on another computer that Athena has been given access to, through
// athena-connect. Every request goes to the connector, which resolves paths
// itself and refuses anything outside the folder; commands run in its
// sandbox. Athena never sees or reasons about the other computer's paths
// beyond what the connector reports.

export interface MachineInfo {
  /** The computer's name, e.g. "work-pc". */
  machine: string;
  /** "linux" | "windows" | "macos" */
  os: string;
  /** The shell commands run in, e.g. "bash" or "powershell". */
  shell: string;
  /** The folder's full path on that computer (for showing only). */
  folder: string;
  /** Whether commands can run there (only when they can be confined to the folder). */
  commands: boolean;
  /** Toolchains the connector can install there when a command needs one and the person says yes (e.g. "rust"). */
  installable?: string[];
  /** Whether commands there can open the null device (NUL); false on Windows before 11 24H2 until the person runs athena-connect setup. */
  nullDevice?: boolean;
  /** Whether commands there can find a path's drive letter (canonicalize); false on Windows until the person runs athena-connect setup. */
  pathNames?: boolean;
  /** Linux: whether each command gets its own process list and /proc (false until the person runs athena-connect setup, on Ubuntu). */
  ownProc?: boolean;
  /** Programs installed there that commands can't reach (the connector's self-check), and the folder each is in. */
  unreachable?: Record<string, string>;
  /** Whether the connector can open a path outside the folder to commands, read only, when the person allows it. */
  canAllow?: boolean;
  /** This folder's dependency cache there (CARGO_HOME, npm's, pip's, Go's and NuGet's caches live in it), as a path. */
  cache?: string;
  /** Toolchains already installed there (found outside the sandbox), and the folder each one's programs are in. */
  installed?: Record<string, string>;
  /** Why commands are off, when they are. */
  commandsOff?: string;
  version: string;
}

export interface StatResult {
  path: string;
  exists: boolean;
  dir: boolean;
  size: number;
  mtime: number;
}

export interface ReadResult {
  path: string;
  text?: string;
  binary: boolean;
  size: number;
  mtime: number;
}

export interface ExecResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

/** Talks to the connector. Requests fail with the connector's reason (e.g. "outside the folder"). */
export interface RemoteHost {
  readonly info: MachineInfo;
  request<T>(op: string, args: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  /** False once the connector has gone away. */
  readonly connected: boolean;
}

export class RemoteError extends Error {}
