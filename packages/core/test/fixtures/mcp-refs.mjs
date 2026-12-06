// An MCP server whose tool describes an argument by reference, as servers written in Rust do. Echoes what it's sent.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "refs", version: "1" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: "clip", inputSchema: { type: "object", properties: { clip: { $ref: "#/$defs/Id" } }, required: ["clip"], $defs: { Id: { type: "integer" } } } }],
}));
server.setRequestHandler(CallToolRequestSchema, async (r) => ({ content: [{ type: "text", text: JSON.stringify(r.params.arguments) }] }));
await server.connect(new StdioServerTransport());
