import path from "node:path";

export function resolvePath(cwd: string, p: string): string {
  const expanded = p.startsWith("~/") ? path.join(process.env.HOME ?? "", p.slice(2)) : p;
  return path.resolve(cwd, expanded);
}

export function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** Show paths relative to the workspace when possible: shorter for the model to read. */
export function displayPath(cwd: string, abs: string): string {
  return isInside(cwd, abs) ? path.relative(cwd, abs) || "." : abs;
}
