// After an edit: the file's errors from its language server, as a line for
// the edit's result, so a broken change is seen at once.

import type { ToolContext } from "../tools/types.ts";
import type { Diagnostic } from "./client.ts";

function severityName(d: Diagnostic) {
  return d.severity === 2 ? "warning" : d.severity === 3 || d.severity === 4 ? "note" : "error";
}

/** A line for the edit result: errors in the file now, from its language server. "" when there's no server for it. */
export async function editDiagnostics(ctx: ToolContext, file: string, text: string): Promise<string> {
  const lsp = ctx.lsp;
  if (!lsp) return "";
  let r;
  try {
    r = await lsp.forFile(file, ctx.ask);
  } catch (e) {
    return `\n(${(e as Error).message})`;
  }
  if (!("client" in r)) return "missing" in r ? "" : "";
  const since = Date.now();
  r.client.sync(file, text);
  r.client.saved(file);
  const diags = r.client.pullsDiagnostics ? await r.client.pullDiagnostics(file, r.spec.diagnosticsMs) : await r.client.diagnosticsAfter(file, since, r.spec.diagnosticsMs, r.spec.settleMs);
  if (diags === undefined) return `\n(The ${r.spec.label} checker hadn't finished; errors, if any, show on the next edit.)`;
  const errors = diags.filter((d) => severityName(d) === "error");
  const warnings = diags.filter((d) => severityName(d) === "warning");
  const fmt = (d: Diagnostic) => `- line ${d.range.start.line + 1}: ${d.message.split("\n")[0]!.slice(0, 300)}${d.code !== undefined ? ` [${d.code}]` : ""}`;
  if (!errors.length) {
    if (warnings.length && warnings.length <= 3) return `\n${r.spec.label} checker: no errors. Warnings:\n${warnings.map(fmt).join("\n")}`;
    return `\n${r.spec.label} checker: no errors in this file.`;
  }
  const shown = errors.slice(0, 12).map(fmt).join("\n");
  return `\n${r.spec.label} errors in this file now (fix them before moving on):\n${shown}${errors.length > 12 ? `\n(and ${errors.length - 12} more)` : ""}`;
}

