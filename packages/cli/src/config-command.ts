// /config in the terminal: the same settings as the web settings page.
//   /config                         what's set
//   /config <key> <value>           a server setting (owner), e.g. research.inBackground on
//   /config me.<key> <value>        one of yours, e.g. me.defaultMode plan
//   /config <key> default           remove it (back to the default)

import type { AthenaClient } from "@athena/server";

const PERSONAL = ["defaultModel", "defaultMode", "longTermMemory", "autoPages", "researchInBackground", "codeMode"];

/** "on" -> true, "64k" -> 65536, "default" -> null; anything else stays text (JSON is accepted too). */
export function parseValue(v: string): unknown {
  const t = v.trim();
  if (/^(on|true|yes)$/i.test(t)) return true;
  if (/^(off|false|no)$/i.test(t)) return false;
  if (/^(default|none|null|unset)$/i.test(t)) return null;
  if (/^\d+(\.\d+)?k$/i.test(t)) return Math.round(parseFloat(t) * 1024);
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  if (/^[[{"]/.test(t)) {
    try {
      return JSON.parse(t);
    } catch {
      /* text */
    }
  }
  return t;
}

/** "a.b.c" and a value -> { a: { b: { c: value } } } */
export function nest(key: string, value: unknown): Record<string, unknown> {
  return key
    .split(".")
    .reverse()
    .reduce<unknown>((acc, k) => ({ [k]: acc }), value) as Record<string, unknown>;
}

type SecretView = { set: boolean; last4?: string; env?: string };
const isSecret = (v: unknown): v is SecretView => !!v && typeof v === "object" && "set" in v;
function show(v: unknown): string {
  if (v === undefined) return "(default)";
  if (isSecret(v)) return v.set ? `set${v.last4 ? `, ending ${v.last4}` : ` from $${v.env}`}` : "not set";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

function flatten(o: Record<string, unknown>, at = ""): [string, unknown][] {
  return Object.entries(o).flatMap(([k, v]) => {
    const key = at ? `${at}.${k}` : k;
    if (v && typeof v === "object" && !Array.isArray(v) && !isSecret(v) && key.split(".").length < 3) return flatten(v as Record<string, unknown>, key);
    return [[key, v] as [string, unknown]];
  });
}

export async function configCommand(client: AthenaClient, args: string): Promise<{ text: string; tone: "dim" | "ok" | "error" }> {
  const m = args.trim().match(/^(\S+)(?:\s+([\s\S]+))?$/);
  try {
    if (!m) {
      const s = await client.settings();
      const lines = ["Yours (me.<key>):", ...PERSONAL.map((k) => `  me.${k} = ${show(s.personal?.[k])}`)];
      if (s.server) {
        lines.push("Server:");
        for (const [k, v] of flatten(s.server)) lines.push(`  ${k} = ${show(v)}`);
      }
      lines.push("Change with /config <key> <value> (on/off, a number, text, or default to remove). The web page: /settings");
      return { text: lines.join("\n"), tone: "dim" };
    }
    const key = m[1]!;
    const raw = m[2];
    if (raw === undefined) {
      const s = await client.settings();
      const v = key.startsWith("me.") ? s.personal?.[key.slice(3)] : key.split(".").reduce<any>((o, k) => o?.[k], s.server);
      return { text: `${key} = ${show(v)}`, tone: "dim" };
    }
    const value = parseValue(raw);
    if (key.startsWith("me.")) {
      const k = key.slice(3);
      if (!PERSONAL.includes(k)) return { text: `Your settings are: ${PERSONAL.map((x) => `me.${x}`).join(", ")}.`, tone: "error" };
      await client.setPersonalSettings({ [k]: value });
      return { text: `${key} = ${show(value ?? undefined)}`, tone: "ok" };
    }
    const r = await client.setServerSettings(nest(key, value));
    // Never echo a key back into the scrollback.
    return { text: `${key} = ${/apiKey$/.test(key) ? (value ? "set" : "removed") : show(value ?? undefined)}. ${r.note ?? ""}`, tone: "ok" };
  } catch (e) {
    return { text: (e as Error).message, tone: "error" };
  }
}
