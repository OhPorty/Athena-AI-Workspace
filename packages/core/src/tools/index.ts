import type { ToolSchema } from "../providers/types.ts";
import { makeFileTool } from "../files/tool.ts";
import { editTool, readTool, writeTool } from "./files.ts";
import { proposePlanTool, todoTool } from "./plan.ts";
import { recallTool } from "./recall.ts";
import { workingNotesTool } from "./working-notes.ts";
import { bashOutputTool, killShellTool } from "./background.ts";
import { globTool, grepTool } from "./search.ts";
import { bashTool } from "./shell.ts";
import type { Tool } from "./types.ts";

export * from "./types.ts";
export { validateArgs } from "./validate.ts";

export const coreTools: Tool[] = [readTool, writeTool, editTool, bashTool, bashOutputTool, killShellTool, globTool, grepTool, recallTool, workingNotesTool, todoTool, makeFileTool];
export { makeFileTool, buildFile, FILE_KINDS } from "../files/tool.ts";
export { BackgroundJobs } from "./background.ts";

/** Offered only in plan mode. */
export { proposePlanTool, todoTool };
export { PlanState, planFromText, type PlanStep, type PlanDecision, type StepStatus } from "./plan.ts";

export function toSchemas(tools: Tool[]): ToolSchema[] {
  return tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
}
