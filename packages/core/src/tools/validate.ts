// Checks a tool call's arguments against the tool's schema before it runs.
// Harmless type slips that small models make all the time ("10" for 10,
// "true" for true) are coerced instead of rejected; anything else comes back
// as one clear message the model can act on.

import type { JSONSchema } from "../providers/types.ts";

export function validateArgs(schema: JSONSchema, args: Record<string, unknown>): { args: Record<string, unknown>; error?: string } {
  const props = schema.properties ?? {};
  const out: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    const spec = props[k];
    if (!spec) continue; // unknown keys are dropped, not fatal
    if (v === null || v === undefined) continue;
    const coerced = coerce(spec, v);
    if (coerced.error) problems.push(`${k}: ${coerced.error}`);
    else out[k] = coerced.value;
  }
  for (const req of schema.required ?? []) {
    if (out[req] === undefined) problems.push(`${req} is required`);
  }
  if (problems.length) {
    const expected = Object.entries(props)
      .map(([k, s]) => `${k} (${s.type ?? "any"}${schema.required?.includes(k) ? ", required" : ""})`)
      .join(", ");
    return { args: out, error: `Invalid arguments: ${problems.join("; ")}. Expected: ${expected}.` };
  }
  return { args: out };
}

function coerce(spec: JSONSchema, v: unknown): { value?: unknown; error?: string } {
  const type = Array.isArray(spec.type) ? spec.type[0] : spec.type;
  switch (type) {
    case "string":
      if (typeof v === "string") return checkEnum(spec, v);
      if (typeof v === "number" || typeof v === "boolean") return checkEnum(spec, String(v));
      return { error: "should be a string" };
    case "integer":
    case "number": {
      const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
      if (typeof n !== "number" || Number.isNaN(n)) return { error: `should be a ${type}` };
      if (type === "integer" && !Number.isInteger(n)) return { value: Math.round(n) };
      return { value: n };
    }
    case "boolean":
      if (typeof v === "boolean") return { value: v };
      if (v === "true" || v === 1) return { value: true };
      if (v === "false" || v === 0) return { value: false };
      return { error: "should be true or false" };
    case "array":
      if (Array.isArray(v)) return { value: v };
      if (typeof v === "string") {
        try {
          const parsed: unknown = JSON.parse(v);
          if (Array.isArray(parsed)) return { value: parsed };
        } catch {
          /* fall through */
        }
      }
      return { error: "should be a list" };
    case "object":
      if (v && typeof v === "object" && !Array.isArray(v)) return { value: v };
      return { error: "should be an object" };
    default:
      return { value: v };
  }
}

function checkEnum(spec: JSONSchema, v: string): { value?: unknown; error?: string } {
  if (spec.enum && !spec.enum.includes(v)) return { error: `should be one of ${spec.enum.map((e) => JSON.stringify(e)).join(", ")}` };
  return { value: v };
}
