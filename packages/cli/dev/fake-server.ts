// A server with a scripted fake model, for working on the terminal and web UI
// without loading a real model (no GPU). Uses the normal token file.
//
//   ATHENA_DB=/tmp/demo.db npx tsx packages/cli/dev/fake-server.ts [port]
//   ATHENA_PORT=<port> node packages/cli/bin/athena.js -m ollama:fake

import { createAgent, loadConfig, type Provider, type StreamEvent } from "@athena/core";
import { startServer } from "@athena/server";

const port = Number(process.argv[2] ?? 8496);
const call = (id: string, name: string, args: Record<string, unknown>): StreamEvent => ({ type: "tool_call", call: { id, name, args } });
const done = (stopReason: "end" | "tool_calls" = "tool_calls"): StreamEvent => ({ type: "done", stopReason, usage: { inputTokens: 5400, outputTokens: 300 } });

function script(): StreamEvent[][] {
  return [
    [{ type: "thinking", text: "The person wants a farewell function next to greet. Read greet.py first." }, { type: "text", text: "I'll look at `greet.py` first." }, call("1", "read", { path: "greet.py" }), done()],
    [{ type: "text", text: "Adding `farewell` below `greet`." }, call("2", "write", { path: "greet.py", content: 'def greet(name):\n    return "Hello, " + name\n\n\ndef farewell(name):\n    return "Goodbye, " + name\n' }), done()],
    [call("3", "bash", { command: "python3 -c 'import greet; print(greet.farewell(\"Ada\"))'" }), done()],
    [{ type: "text", text: "## Done\n\nAdded **`farewell(name)`** to `greet.py`:\n\n```python\ndef farewell(name):\n    return \"Goodbye, \" + name\n```\n\n- Checked it: `farewell(\"Ada\")` prints `Goodbye, Ada`.\n- `greet` is unchanged." }, done("end")],
  ];
}

const fake: Provider = {
  id: "fake",
  async *chat() {
    const round = rounds.shift() ?? [{ type: "text", text: "(the demo script has ended)" }, done("end")];
    for (const ev of round) {
      await new Promise((r) => setTimeout(r, 150));
      yield ev;
    }
  },
  async listModels() {
    return [];
  },
};
let rounds = script();

const config = await loadConfig();
const server = await startServer({ config, port, factory: (o) => createAgent({ ...o, provider: fake, snapshots: false }) });
console.log(`fake-model Athena server on ${server.url}`);
