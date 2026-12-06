// A tiny MCP server for tests: one read-only tool and one that changes state.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "echo", version: "1.0.0" });
const notes = [];
server.registerTool("echo", { description: "Echo text back", inputSchema: { text: z.string() }, annotations: { readOnlyHint: true } }, async ({ text }) => ({
  content: [{ type: "text", text: `echo: ${text}` }],
}));
server.registerTool("add_note", { description: "Store a note", inputSchema: { note: z.string() } }, async ({ note }) => {
  notes.push(note);
  return { content: [{ type: "text", text: `${notes.length} notes stored` }] };
});
server.registerTool("broken", { description: "Always fails", inputSchema: {} }, async () => ({ isError: true, content: [{ type: "text", text: "it broke" }] }));
await server.connect(new StdioServerTransport());
