import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { closeMcp, mcpTools } from "../src/extensions/mcp.ts";
import { modeApproval } from "../src/permissions/modes.ts";
import { validateArgs } from "../src/tools/validate.ts";
import type { ToolContext } from "../src/tools/types.ts";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-echo.mjs");
const ctx: ToolContext = { cwd: "/", readFiles: new Map(), allowedRoots: [], ask: async () => false };

afterAll(() => closeMcp());

describe("MCP servers", () => {
  it("lists a server's tools and calls them", async () => {
    const { tools, status } = await mcpTools({ notes: { command: process.execPath, args: [fixture] } });
    expect(status).toEqual([{ name: "notes", ok: true, tools: 3 }]);
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(["mcp__notes__add_note", "mcp__notes__broken", "mcp__notes__echo"]);
    expect(byName.mcp__notes__echo!.readOnly).toBe(true);
    expect(byName.mcp__notes__add_note!.readOnly).toBe(false);
    expect(byName.mcp__notes__echo!.parameters.properties?.text).toBeTruthy();
    expect((await byName.mcp__notes__echo!.run({ text: "hi" }, ctx)).content).toBe("echo: hi");
    expect((await byName.mcp__notes__add_note!.run({ note: "a" }, ctx)).content).toBe("1 notes stored");
    expect(await byName.mcp__notes__broken!.run({}, ctx)).toEqual({ content: "it broke", isError: true });
  });

  it("spells out arguments described by reference, so the model sees their type and slips are corrected", async () => {
    const { tools } = await mcpTools({ refs: { command: process.execPath, args: [path.join(path.dirname(fixture), "mcp-refs.mjs")] } });
    expect(tools[0]!.parameters.properties).toEqual({ clip: { type: "integer" } });
    const checked = validateArgs(tools[0]!.parameters, { clip: "20" });
    expect((await tools[0]!.run(checked.args, ctx)).content).toBe('{"clip":20}');
  });

  it("reports a server that won't start, without failing", async () => {
    const { tools, status } = await mcpTools({ ghost: { command: "/nonexistent/server" } });
    expect(tools).toEqual([]);
    expect(status[0]).toMatchObject({ name: "ghost", ok: false });
  });

  it("asks before MCP tools that can change things, except in full auto", () => {
    expect(modeApproval("auto-edit", "mcp__notes__add_note", false, {})).toContain("notes tools");
    expect(modeApproval("full-auto", "mcp__notes__add_note", false, {})).toBeUndefined();
    expect(modeApproval("ask", "mcp__notes__echo", true, {})).toBeUndefined();
  });
});
