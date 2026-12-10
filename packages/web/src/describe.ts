// Tool calls in plain words, for people rather than logs.

export interface ToolWords {
  /** Past tense, for a finished step: "Edited greet.py" */
  done: string;
  /** Present tense, while it runs: "Editing greet.py" */
  doing: string;
  /** For a permission question: "edit greet.py" */
  ask: string;
  /** A literal detail worth showing in code style (a command, a pattern). */
  detail?: string;
}

const base = (p: unknown) => (typeof p === "string" ? p.split("/").filter(Boolean).at(-1) ?? p : "");
const short = (s: unknown, n = 60) => {
  const t = typeof s === "string" ? s.replace(/\s+/g, " ").trim() : "";
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function describeTool(name: string, args: Record<string, unknown>): ToolWords {
  const file = base(args.path);
  switch (name) {
    case "read":
      return { done: `Read ${file}`, doing: `Reading ${file}`, ask: `read ${args.path}` };
    case "write":
      return { done: `Wrote ${file}`, doing: `Writing ${file}`, ask: `write ${file}` };
    case "edit":
      return { done: `Edited ${file}`, doing: `Editing ${file}`, ask: `edit ${file}` };
    case "bash":
      return args.background
        ? { done: "Started a background command", doing: "Starting a background command", ask: "start a background command", detail: short(args.command) }
        : { done: "Ran a command", doing: "Running a command", ask: "run a command", detail: short(args.command) };
    case "show_file":
      return { done: `Showed ${file}`, doing: `Showing ${file}`, ask: `show ${file}` };
    case "run_page":
      return { done: `Ran ${args.page ? file || String(args.page) : "the page"}`, doing: `Running ${args.page ? file || String(args.page) : "the page"}`, ask: "run the page" };
    case "repl":
      return { done: "Ran a script", doing: "Running a script", ask: "run a script", detail: short(args.code) };
    case "bash_output":
      return { done: "Checked a background command", doing: "Checking a background command", ask: "check a background command" };
    case "kill_shell":
      return { done: "Stopped a background command", doing: "Stopping a background command", ask: "stop a background command" };
    case "glob":
      return { done: "Looked for files", doing: "Looking for files", ask: "look for files", detail: short(args.pattern) };
    case "grep":
      return { done: "Searched the code", doing: "Searching the code", ask: "search the code", detail: short(args.pattern) };
    case "web_search":
      return { done: `Searched the web for "${short(args.query, 50)}"`, doing: `Searching the web for "${short(args.query, 50)}"`, ask: "search the web" };
    case "web_fetch": {
      const host = typeof args.url === "string" ? args.url.replace(/^https?:\/\//, "").split("/")[0] : "a page";
      return { done: `Read ${host}`, doing: `Reading ${host}`, ask: `read ${host}`, detail: short(args.url, 70) };
    }
    case "page":
      return { done: `Made a page: ${short(args.title, 60)}`, doing: `Making a page: ${short(args.title, 60)}`, ask: "make a page" };
    case "research":
      return { done: `Researched "${short(args.question, 60)}"`, doing: `Researching "${short(args.question, 60)}"`, ask: "research a question on the web" };
    case "make_file":
      return { done: `Made ${file}`, doing: `Making ${file}`, ask: `make ${file}` };
    case "github_repo":
      return { done: `Looked through ${short(args.repo, 50)}`, doing: `Looking through ${short(args.repo, 50)}`, ask: "explore a GitHub repository" };
    case "memory":
      return { done: "Updated memory", doing: "Saving to memory", ask: "save to memory" };
    case "notes":
      return { done: "Used your notes", doing: "Working with your notes", ask: `${args.action ?? "use"} your notes` };
    case "schedule":
      return { done: "Scheduled a task", doing: "Scheduling a task", ask: "schedule a task" };
    case "recall":
      return { done: "Looked back in the conversation", doing: "Looking back in the conversation", ask: "look back in the conversation" };
    case "working_notes":
      return { done: "Updated its working notes", doing: "Updating its working notes", ask: "update its working notes" };
    case "todo":
      return { done: "Updated the plan", doing: "Updating the plan", ask: "update the plan" };
    case "propose_plan":
      return { done: "Proposed a plan", doing: "Writing a plan", ask: "propose a plan" };
    case "skill":
      return { done: `Loaded the ${short(args.name, 30)} skill`, doing: `Loading the ${short(args.name, 30)} skill`, ask: "load a skill" };
    case "task":
      return { done: `A helper ${args.kind === "general" ? "worked on" : "looked into"}: ${short(args.description, 50)}`, doing: `A helper is working on: ${short(args.description, 50)}`, ask: "start a helper" };
  }
  if (name.startsWith("mcp__")) {
    const [, server, tool] = name.split("__");
    const words = (tool ?? "").replace(/_/g, " ");
    return { done: `${server}: ${words}`, doing: `${server}: ${words}`, ask: `use ${server} (${words})` };
  }
  return { done: `Used ${name}`, doing: `Using ${name}`, ask: `use ${name}` };
}

/** "Read 2 files, edited greet.py and ran 3 commands" */
export function summarizeActivity(tools: { name: string; args: Record<string, unknown> }[]): string {
  const count = (names: string[]) => tools.filter((t) => names.includes(t.name)).length;
  const files = (names: string[]) => [...new Set(tools.filter((t) => names.includes(t.name)).map((t) => base(t.args.path)))];
  const parts: string[] = [];
  const read = files(["read"]);
  if (read.length) parts.push(read.length === 1 ? `read ${read[0]}` : `read ${read.length} files`);
  const changed = files(["write", "edit"]);
  if (changed.length) parts.push(changed.length === 1 ? `edited ${changed[0]}` : `changed ${changed.length} files`);
  const searches = count(["glob", "grep"]);
  if (searches) parts.push(searches === 1 ? "searched once" : `searched ${searches} times`);
  const commands = count(["bash"]);
  if (commands) parts.push(commands === 1 ? "ran a command" : `ran ${commands} commands`);
  const searches2 = count(["web_search"]);
  if (searches2) parts.push(searches2 === 1 ? "searched the web" : `searched the web ${searches2} times`);
  const pages = count(["web_fetch"]);
  if (pages) parts.push(pages === 1 ? "read a web page" : `read ${pages} web pages`);
  const helpers = count(["task"]);
  if (helpers) parts.push(helpers === 1 ? "asked a helper" : `asked ${helpers} helpers`);
  // Anything not described above (recall, skills, MCP tools, ...), excluding plan bookkeeping.
  const described = count(["read", "write", "edit", "glob", "grep", "bash", "task", "todo", "propose_plan", "web_search", "web_fetch"]);
  const leftover = tools.length - described;
  if (leftover > 0) parts.push(leftover === 1 ? "one more step" : `${leftover} more steps`);
  if (!parts.length) return count(["todo", "propose_plan"]) ? "Updated the plan" : "Worked on it";
  const text = parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  return text[0]!.toUpperCase() + text.slice(1);
}
