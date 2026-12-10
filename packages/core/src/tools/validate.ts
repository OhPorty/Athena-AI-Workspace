// Checks a tool call's arguments against the tool's schema before it runs.
// Harmless type slips that small models make all the time ("10" for 10,
// "true" for true, a list or object written as a JSON string) are coerced
// instead of rejected, at any depth; anything else comes back as one clear
// message the model can act on. Schemas come here already resolved (schema.ts).

import type { JSONSchema } from "../providers/types.ts";

export function validateArgs(schema: JSONSchema, args: Record<string, unknown>): { args: Record<string, unknown>; error?: string } {
  const props = schema.properties ?? {};
  // Unknown keys are dropped, not fatal, unless the schema is open to any.
  const open = schema.additionalProperties === true || typeof schema.additionalProperties === "object" || !schema.properties;
  const out: Record<string, unknown> = {};
  const problems: string[] = [];
  for (const [k, v] of Object.entries(args)) {
    const spec = props[k];
    if (v === null || v === undefined) continue;
    if (!spec) {
      if (open) out[k] = v;
      continue;
    }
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

type Coerced = { value?: unknown; error?: string };

function coerce(spec: JSONSchema, v: unknown): Coerced {
  const choices = spec.anyOf ?? spec.oneOf;
  if (choices?.length && !spec.type) {
    // A value that already fits one of the choices is right as it is; otherwise the first it can become.
    if (choices.some((c) => fits(c, v))) return { value: v };
    for (const c of choices) {
      const r = coerce(c, v);
      if (!r.error && fits(c, r.value)) return r;
    }
    return { value: v }; // the tool itself decides
  }
  if (Array.isArray(spec.type)) {
    const types = spec.type.filter((t) => t !== "null");
    if (v === null && types.length < spec.type.length) return { value: v };
    const exact = types.find((t) => typeMatches(t, v));
    if (exact) return coerce({ ...spec, type: exact }, v);
    let first: Coerced | undefined;
    for (const t of types) {
      const r = coerce({ ...spec, type: t }, v);
      if (!r.error) return r;
      first ??= r;
    }
    return first ?? { value: v };
  }
  switch (spec.type) {
    case "string":
      if (typeof v === "string") return checkEnum(spec, v);
      if (typeof v === "number" || typeof v === "boolean") return checkEnum(spec, String(v));
      return { error: "should be a string" };
    case "integer":
    case "number": {
      const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
      if (typeof n !== "number" || Number.isNaN(n)) return { error: `should be a ${spec.type}` };
      if (spec.type === "integer" && !Number.isInteger(n)) return { value: Math.round(n) };
      return { value: n };
    }
    case "boolean":
      if (typeof v === "boolean") return { value: v };
      if (v === "true" || v === 1) return { value: true };
      if (v === "false" || v === 0) return { value: false };
      return { error: "should be true or false" };
    case "array": {
      // A single string where a list of strings goes is a list of one (models send one note, one id, as is).
      const one = typeof v === "string" && v.trim() && (spec.items as { type?: unknown } | undefined)?.type === "string" && !Array.isArray(parsed(v)) ? [v] : undefined;
      const list = Array.isArray(v) ? v : (one ?? parsed(v));
      if (!Array.isArray(list)) return { error: "should be a list" };
      if (!spec.items) return { value: list };
      const out: unknown[] = [];
      for (const [i, item] of list.entries()) {
        const r = coerce(spec.items, item);
        if (r.error) return { error: `item ${i + 1} ${r.error}` };
        out.push(r.value);
      }
      return { value: out };
    }
    case "object": {
      const obj = isObject(v) ? v : parsed(v);
      if (!isObject(obj)) return { error: "should be an object" };
      if (!spec.properties) return { value: obj };
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(obj)) {
        const p = spec.properties[k];
        // Inside an object nothing is dropped, and what can't be coerced goes through for the tool to judge.
        const r = p && x !== null && x !== undefined ? coerce(p, x) : { value: x };
        out[k] = r.error ? x : r.value;
      }
      return { value: out };
    }
    default:
      return { value: v };
  }
}

/** Whether a value satisfies a schema as it stands (types, required keys, fixed values). */
function fits(spec: JSONSchema, v: unknown): boolean {
  if (spec.const !== undefined) return v === spec.const;
  if (spec.enum) return spec.enum.includes(v);
  const choices = spec.anyOf ?? spec.oneOf;
  if (choices?.length && !spec.type) return choices.some((c) => fits(c, v));
  const types = spec.type === undefined ? [] : Array.isArray(spec.type) ? spec.type : [spec.type];
  if (types.length && !types.some((t) => typeMatches(t, v))) return false;
  if (isObject(v)) {
    if ((spec.required ?? []).some((k) => v[k] === undefined)) return false;
    for (const [k, p] of Object.entries(spec.properties ?? {})) if (v[k] !== undefined && !fits(p, v[k])) return false;
  }
  if (Array.isArray(v) && spec.items) return v.every((x) => fits(spec.items!, x));
  return true;
}

function typeMatches(type: string, v: unknown): boolean {
  switch (type) {
    case "null":
      return v === null;
    case "integer":
      return Number.isInteger(v);
    case "array":
      return Array.isArray(v);
    case "object":
      return isObject(v);
    default:
      return typeof v === type;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function parsed(v: unknown): unknown {
  if (typeof v !== "string") return undefined;
  try {
    return JSON.parse(v);
  } catch {
    return undefined;
  }
}

function checkEnum(spec: JSONSchema, v: string): Coerced {
  if (spec.enum && !spec.enum.includes(v)) return { error: `should be one of ${spec.enum.map((e) => JSON.stringify(e)).join(", ")}` };
  return { value: v };
}
