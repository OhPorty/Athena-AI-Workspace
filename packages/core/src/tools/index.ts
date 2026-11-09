import type { ToolSchema } from "../providers/types.ts";
import { editTool, readTool, writeTool } from "./files.ts";
import { recallTool } from "./recall.ts";
import { globTool, grepTool } from "./search.ts";
import { bashTool } from "./shell.ts";
import type { Tool } from "./types.ts";

export * from "./types.ts";
export { validateArgs } from "./validate.ts";

export const coreTools: Tool[] = [readTool, writeTool, editTool, bashTool, globTool, grepTool, recallTool];

export function toSchemas(tools: Tool[]): ToolSchema[] {
  return tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}
