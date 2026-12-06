// read shows each line as number, tab, text. Models sometimes copy that
// prefix, or just its tab, into an edit or a rewrite. It is left out again
// here, but only when the file itself shows that it doesn't belong: text that
// is right as it stands is never changed.

type Prefix = RegExp;
/** What can be copied along: the number and the tab, or the tab alone. */
const PREFIXES: Prefix[] = [/^[ ]*\d+\t/, /^\t/];

const textLines = (s: string) => s.split("\n").filter((l) => l.trim());
const allHave = (s: string, p: Prefix) => {
  const lines = textLines(s);
  return lines.length > 0 && lines.every((l) => p.test(l));
};
const without = (s: string, p: Prefix) => s.split("\n").map((l) => l.replace(p, "")).join("\n");

/** Added to the result, so the model knows what happened. */
export const PREFIX_NOTE = " The line numbers or tabs that read puts before each line were left out.";

/**
 * The old and new text of an edit as they were meant. Only looked at when old_text isn't in the file as given:
 * if every line of it carries the prefix, and without it the text is found, that is what was meant.
 */
export function meantEdit(file: string, oldText: string, newText: string): { oldText: string; newText: string; note: string } {
  const asIs = { oldText, newText, note: "" };
  if (file.includes(oldText)) return asIs;
  for (const p of PREFIXES) {
    if (!allHave(oldText, p)) continue;
    const bare = without(oldText, p);
    // Copied lines are whole lines, so what was meant starts where a line does.
    if (!bare.trim() || !`\n${file}`.includes(`\n${bare}`)) continue;
    // New text without any prefix was already written as meant; a mix is only clear in a file that has none itself.
    const lines = textLines(newText);
    const clear = !lines.some((l) => p.test(l)) || allHave(newText, p) || !textLines(file).some((l) => p.test(l));
    if (!clear) continue;
    return { oldText: bare, newText: without(newText, p), note: PREFIX_NOTE };
  }
  const indented = meantIndent(file, oldText, newText);
  return indented ? { ...indented, note: INDENT_NOTE } : asIs;
}

export const INDENT_NOTE = " The indentation was written as the file has it.";

const indentOf = (l: string) => l.match(/^[ \t]*/)![0];

/**
 * Whole lines that are in the file exactly once but for how far they are indented (tabs for spaces, say). The new text
 * gets the file's indentation, if it is clear which: one of old_text's always stands for the same one of the file's.
 */
function meantIndent(file: string, oldText: string, newText: string): { oldText: string; newText: string } | undefined {
  const end = /\n$/.test(oldText) ? "\n" : "";
  const want = oldText.replace(/\n$/, "").split("\n");
  if (!want.some((l) => l.trim())) return undefined;
  const lines = file.split("\n");
  const at: number[] = [];
  for (let i = 0; i + want.length <= lines.length; i++) if (want.every((l, k) => l.trim() === lines[i + k]!.trim())) at.push(i);
  if (at.length !== 1) return undefined;
  const found = lines.slice(at[0], at[0]! + want.length);
  const as = new Map<string, string>();
  for (const [k, l] of want.entries()) {
    if (!l.trim()) continue;
    const [given, real] = [indentOf(l), indentOf(found[k]!)];
    if ((as.get(given) ?? real) !== real) return undefined;
    as.set(given, real);
  }
  const unit = lines.some((l) => l.startsWith("\t")) ? (lines.some((l) => /^ {2}/.test(l)) ? undefined : "\t") : " ";
  const out: string[] = [];
  for (const l of newText.split("\n")) {
    if (!l.trim()) {
      out.push(l.trim());
      continue;
    }
    const given = indentOf(l);
    const base = [...as.keys()].filter((g) => given.startsWith(g)).sort((a, b) => b.length - a.length)[0];
    if (base === undefined) return undefined;
    const more = given.slice(base.length);
    // Further in than any line it replaces: only when that is written the file's way.
    if (more && (unit === undefined || [...more].some((ch) => ch !== unit))) return undefined;
    out.push(as.get(base)! + more + l.slice(given.length));
  }
  const old = found.join("\n") + end;
  return file.includes(old) ? { oldText: old, newText: out.join("\n") } : undefined;
}

/** Whether content is worth comparing with the file it replaces. */
export const mayHavePrefix = (content: string) => PREFIXES.some((p) => allHave(content, p));

/**
 * The new content of an existing file as it was meant. The prefix is left out when every line carries it and most of
 * the file's present lines are in the new content only once it is gone.
 */
export function meantContent(file: string, content: string): { content: string; changed: boolean } {
  for (const p of PREFIXES) {
    if (!allHave(content, p)) continue;
    const bare = without(content, p);
    const now = [...new Set(textLines(file))];
    const given = new Set(content.split("\n"));
    const meant = new Set(bare.split("\n"));
    const explained = now.filter((l) => meant.has(l) && !given.has(l)).length;
    if (explained >= 2 && explained * 2 >= now.length) return { content: bare, changed: true };
  }
  return { content, changed: false };
}
