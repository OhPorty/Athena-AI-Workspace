// Show a file to the person: an .html page opens beside the chat, and a
// document or image is offered to open or download. For files that already
// exist ("let me see the plan"); reading a file back as text isn't showing it.

import { promises as fs } from "node:fs";
import path from "node:path";
import { SHOWN_TYPES } from "../files/made.ts";
import { isInside, resolvePath } from "./paths.ts";
import { fail, type Tool } from "./types.ts";

const PAGE = /\.html?$/i;

/** A page's <title>, else its file name. */
export async function pageTitle(file: string): Promise<string> {
  const head = await fs.readFile(file, "utf8").then((t) => t.slice(0, 4000), () => "");
  return head.match(/<title[^>]*>([^<]+)<\/title>/i)?.[1]?.trim() || path.basename(file);
}

export const showFileTool: Tool = {
  name: "show_file",
  description:
    "Show a file in the workspace to the person: an .html file opens as a page beside the chat, and a document (docx, xlsx, pptx, pdf, csv) or image is offered to open or download. Use it when they ask to see, open, view or get a file.",
  readOnly: true,
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "The file, relative to the workspace or absolute" } },
    required: ["path"],
  },
  async run(args, ctx) {
    const abs = resolvePath(ctx.cwd, String(args.path));
    if (!isInside(ctx.cwd, abs)) return fail(`${String(args.path)} is outside the workspace, so it can't be shown. Copy it into the workspace first if the person wants to see it.`);
    const st = await fs.stat(abs).catch(() => undefined);
    if (!st?.isFile()) return fail(`There is no file ${String(args.path)}.`);
    const rel = path.relative(ctx.cwd, abs).split(path.sep).join("/");
    if (PAGE.test(rel)) {
      const title = await pageTitle(abs);
      return { content: `Showed the page ${rel} ("${title}") beside the chat; the person sees it now.`, page: { path: rel, title } };
    }
    if (SHOWN_TYPES.has(path.extname(rel).toLowerCase())) {
      return { content: `Offered ${rel} to the person to open or download.`, files: [{ path: rel, bytes: st.size }] };
    }
    return fail(`Only .html pages, documents (docx, xlsx, pptx, pdf, csv) and images can be shown; ${rel} is neither. Put what they need in your answer instead.`);
  },
};
