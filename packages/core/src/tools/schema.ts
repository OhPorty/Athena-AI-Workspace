// Tool schemas as models and validation need them: plain and self-contained.
// Outside tools (MCP) often describe an argument by reference ("$ref":
// "#/$defs/ClipId"). Engines such as Ollama drop the reference, so the model
// never learns the type, and checking can't see it either. Here references
// are replaced by what they point to, once, when the tool is loaded.

import type { JSONSchema } from "../providers/types.ts";

/** Stops a deeply shared schema from growing without end; past it, references keep only their outline. */
const MAX_NODES = 3000;

export function resolveSchema(schema: JSONSchema): JSONSchema {
  const root = schema;
  let nodes = 0;

  const lookup = (ref: string): JSONSchema | undefined => {
    if (ref === "#") return root;
    if (!ref.startsWith("#/")) return undefined;
    let at: unknown = root;
    for (const raw of ref.slice(2).split("/")) {
      let key = raw.replace(/~1/g, "/").replace(/~0/g, "~");
      try {
        key = decodeURIComponent(key);
      } catch {
        /* not percent-encoded after all */
      }
      at = at && typeof at === "object" ? (at as Record<string, unknown>)[key] : undefined;
    }
    return at && typeof at === "object" ? (at as JSONSchema) : undefined;
  };

  const walk = (s: JSONSchema, open: string[]): JSONSchema => {
    if (!s || typeof s !== "object") return s; // true/false schemas
    nodes++;
    if (s.$ref !== undefined) {
      const { $ref, ...own } = s;
      const target = lookup($ref);
      if (!target) return walk(own, open);
      // A schema that contains itself (or too much of everything): its outline is enough.
      if (open.includes($ref) || nodes > MAX_NODES) {
        return { ...(target.type ? { type: target.type } : {}), ...(target.description ? { description: target.description } : {}), ...own };
      }
      // What's written next to the reference (usually a description) wins over what it points to.
      return { ...walk(target, [...open, $ref]), ...walk(own, open) };
    }
    const { $defs: _d, definitions: _e, $schema: _s, ...rest } = s;
    const out: JSONSchema = { ...rest };
    if (s.properties) out.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, walk(v, open)]));
    if (s.items) out.items = walk(s.items, open);
    if (s.additionalProperties && typeof s.additionalProperties === "object") out.additionalProperties = walk(s.additionalProperties, open);
    if (s.allOf) {
      delete out.allOf;
      const parts = s.allOf.map((p) => walk(p, open));
      return parts.reduce<JSONSchema>(merge, out);
    }
    for (const key of ["anyOf", "oneOf"] as const) {
      const list = s[key];
      if (!list) continue;
      out[key] = list.map((p) => walk(p, open));
      // A choice between fixed words is an enum (the form every engine passes on).
      if (out.enum === undefined && out[key]!.length && out[key]!.every((p) => typeof p.const === "string")) {
        const options = out[key]!;
        delete out[key];
        out.type = "string";
        out.enum = options.map((p) => p.const);
        const notes = options.filter((p) => p.description).map((p) => `${JSON.stringify(p.const)}: ${p.description}`);
        if (notes.length) out.description = [out.description, notes.join("; ")].filter(Boolean).join(" ");
      }
    }
    return out;
  };

  return walk(schema, []);
}

function merge(a: JSONSchema, b: JSONSchema): JSONSchema {
  return {
    ...b,
    ...a,
    ...(a.properties || b.properties ? { properties: { ...b.properties, ...a.properties } } : {}),
    ...(a.required || b.required ? { required: [...new Set([...(a.required ?? []), ...(b.required ?? [])])] } : {}),
  };
}
