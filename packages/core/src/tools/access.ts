// Reading outside the workspace asks first, as in Claude Code. A yes covers
// that folder for the rest of the session, so the person isn't asked again
// for every file in it.

import { promises as fs } from "node:fs";
import path from "node:path";
import { isInside } from "./paths.ts";
import type { ToolContext } from "./types.ts";

/** Where the model may write without asking: the workspace and its scratch folder. */
export function writableRoots(ctx: ToolContext): string[] {
  return ctx.scratchDir ? [ctx.cwd, ctx.scratchDir] : [ctx.cwd];
}

export function canReadWithoutAsking(ctx: ToolContext, abs: string): boolean {
  return writableRoots(ctx).some((root) => isInside(root, abs)) || ctx.allowedRoots.some((root) => isInside(root, abs));
}

export async function allowRead(ctx: ToolContext, tool: string, abs: string): Promise<boolean> {
  if (canReadWithoutAsking(ctx, abs)) return true;
  const st = await fs.stat(abs).catch(() => undefined);
  const dir = st?.isDirectory() ? abs : path.dirname(abs);
  const allowed = await ctx.ask({ tool, summary: `Read ${abs}`, reason: `This is outside the workspace. Allowing it lets Athena read anything in ${dir} for this session.` });
  if (allowed) ctx.allowedRoots.push(dir);
  return allowed;
}

export const declinedOutside = (abs: string) =>
  `The person declined access to ${abs}, which is outside the workspace. Work with what is in the workspace, or ask them.`;
