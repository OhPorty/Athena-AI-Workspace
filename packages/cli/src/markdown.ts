// Markdown to styled terminal text, in Athena's colors.
import chalk from "chalk";
import { Marked } from "marked";
import { markedTerminal } from "marked-terminal";
import { theme } from "./theme.ts";

let current: { width: number; marked: Marked } | undefined;

function build(width: number): Marked {
  const marked = new Marked();
  marked.use(
    markedTerminal({
      width,
      reflowText: true,
      tab: 2,
      firstHeading: chalk.hex(theme.goldBright).bold,
      heading: chalk.hex(theme.gold).bold,
      strong: chalk.bold,
      em: chalk.italic,
      codespan: chalk.hex(theme.tealBright),
      code: chalk.hex(theme.tealBright),
      link: chalk.hex(theme.teal).underline,
      href: chalk.hex(theme.teal).underline,
      blockquote: chalk.hex(theme.dim).italic,
      listitem: chalk.reset,
      table: chalk.reset,
      paragraph: chalk.reset,
      showSectionPrefix: false,
    }),
  );
  return marked;
}

export function renderMarkdown(md: string, width = process.stdout.columns || 100): string {
  if (!current || current.width !== width) current = { width, marked: build(Math.max(40, width - 2)) };
  try {
    return polish(String(current.marked.parse(md)).replace(/\n+$/, ""));
  } catch {
    return md;
  }
}

const codeStyle = chalk.hex(theme.tealBright);
/** marked-terminal leaves inline markup inside list items unrendered, and uses "*" bullets. */
function polish(out: string): string {
  return out
    .replace(/^(\s*)\* /gm, "$1• ")
    .replace(/`([^`\n]+)`/g, (_m, code: string) => codeStyle(code))
    .replace(/\*\*([^*\n]+)\*\*/g, (_m, b: string) => chalk.bold(b));
}
