// Tool JSON-Schema sanitising per dialect and tool-call id remapping (providers.md §5.1/§5.2).
import type { ToolDef } from "./types";
import { fnv1a } from "./util";

export type SchemaTarget = "openai" | "anthropic" | "gemini" | "strict";

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** Keywords Gemini's function declarations (OpenAPI 3.0 subset) reject. */
const GEMINI_DROP = new Set([
  "$schema", "$id", "$ref", "$defs", "definitions", "$comment", "additionalProperties", "patternProperties", "unevaluatedProperties",
  "dependentRequired", "dependentSchemas", "if", "then", "else", "not", "const", "contentEncoding", "contentMediaType",
  "examples", "default", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "propertyNames", "minProperties", "maxProperties",
  "uniqueItems", "readOnly", "writeOnly", "deprecated", "title",
]);
const COMMON_DROP = new Set(["$schema", "$id", "$comment"]);

function isObj(v: unknown): v is Record<string, Json> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Resolves local "#/$defs/x" / "#/definitions/x" references (cycles are cut after depth 8). */
function inlineRefs(node: Json, root: Record<string, Json>, depth = 0): Json {
  if (Array.isArray(node)) return node.map((n) => inlineRefs(n, root, depth));
  if (!isObj(node)) return node;
  const ref = node.$ref;
  if (typeof ref === "string" && ref.startsWith("#/")) {
    if (depth > 8) return { type: "object" };
    const parts = ref.slice(2).split("/").map((p) => p.replace(/~1/g, "/").replace(/~0/g, "~"));
    let target: Json | undefined = root;
    for (const p of parts) target = isObj(target) ? target[p] : undefined;
    if (target !== undefined) {
      const { $ref: _ignored, ...rest } = node;
      void _ignored;
      const resolved = inlineRefs(target, root, depth + 1);
      return isObj(resolved) ? { ...resolved, ...(inlineRefs(rest, root, depth) as Record<string, Json>) } : resolved;
    }
  }
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(node)) out[k] = inlineRefs(v, root, depth);
  return out;
}

function clean(node: Json, target: SchemaTarget, isPropertiesMap = false): Json {
  if (Array.isArray(node)) return node.map((n) => clean(n, target));
  if (!isObj(node)) return node;
  const out: Record<string, Json> = {};
  for (const [k, v] of Object.entries(node)) {
    if (isPropertiesMap) {
      // keys are property names, not keywords
      out[k] = clean(v, target);
      continue;
    }
    if (COMMON_DROP.has(k)) continue;
    if (k === "$defs" || k === "definitions") continue; // inlined
    if (target === "gemini" && GEMINI_DROP.has(k)) continue;
    if (k === "properties" && isObj(v)) out[k] = clean(v, target, true);
    else out[k] = clean(v, target);
  }
  if (target === "gemini") {
    // Gemini: type arrays ["string","null"] → type + nullable; anyOf with null → nullable
    if (Array.isArray(out.type)) {
      const types = out.type.filter((t) => t !== "null");
      if (types.length !== out.type.length) out.nullable = true;
      out.type = (types[0] ?? "string") as Json;
    }
    if (out.format && out.type === "string" && !["enum", "date-time"].includes(String(out.format))) delete out.format;
    if (Array.isArray(out.enum)) out.enum = out.enum.map((e) => String(e));
  }
  if (target === "strict" && out.type === "object") {
    // OpenAI strict mode: every property required, no additional properties
    const props = isObj(out.properties) ? Object.keys(out.properties) : [];
    out.required = props;
    out.additionalProperties = false;
  }
  if ((target === "openai" || target === "strict" || target === "anthropic") && out.type === "object" && out.properties === undefined) out.properties = {};
  return out;
}

/** Returns a sanitised deep copy of a tool's parameter schema for the given dialect. */
export function sanitizeSchema(schema: object | undefined | null, target: SchemaTarget): object {
  const base: Json = isObj(schema as Json) ? (schema as Record<string, Json>) : { type: "object", properties: {} };
  const root = base as Record<string, Json>;
  const inlined = inlineRefs(base, root);
  const cleaned = clean(inlined, target);
  const out = isObj(cleaned) ? cleaned : { type: "object", properties: {} };
  if (!out.type) out.type = "object";
  return out;
}

/** Unwraps OpenAI-format tool objects ({type:"function", function:{…}}) into canonical ToolDefs. */
export function toolDefsFromOpenAI(list: unknown): ToolDef[] {
  if (!Array.isArray(list)) return [];
  const out: ToolDef[] = [];
  for (const t of list) {
    if (!isObj(t as Json)) continue;
    const r = t as Record<string, unknown>;
    const fn = (isObj(r.function as Json) ? r.function : r) as Record<string, unknown>;
    const name = typeof fn.name === "string" ? fn.name : null;
    if (!name) continue;
    const def: ToolDef = { name, parameters: isObj(fn.parameters as Json) ? (fn.parameters as object) : { type: "object", properties: {} } };
    if (typeof fn.description === "string") def.description = fn.description;
    if (typeof fn.strict === "boolean") def.strict = fn.strict;
    out.push(def);
  }
  return out;
}

/** Canonical ToolDef → OpenAI Chat Completions tool object. */
export function toOpenAITool(t: ToolDef): { type: "function"; function: Record<string, unknown> } {
  const fn: Record<string, unknown> = { name: t.name, parameters: sanitizeSchema(t.parameters, t.strict ? "strict" : "openai") };
  if (t.description) fn.description = t.description;
  if (t.strict) fn.strict = true;
  return { type: "function", function: fn };
}

const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/**
 * Stable per-request id remapper (Mistral requires /^[a-zA-Z0-9]{9}$/ tool-call ids).
 * Ids that already match are kept; others map to a 9-char hash, collision-free within the request.
 */
export function createToolIdMapper(format: "mistral9"): (id: string) => string {
  void format;
  const map = new Map<string, string>();
  const used = new Set<string>();
  return (id: string) => {
    if (!id) return id;
    const hit = map.get(id);
    if (hit) return hit;
    let out = id;
    if (!/^[a-zA-Z0-9]{9}$/.test(id) || used.has(id)) {
      let seed = id;
      for (let attempt = 0; ; attempt++) {
        let h = fnv1a(seed);
        let h2 = fnv1a(seed + "#");
        let s = "";
        for (let i = 0; i < 9; i++) {
          const v = i < 5 ? h : h2;
          s += ALNUM[v % 62];
          if (i < 5) h = Math.floor(h / 62) ^ Math.imul(h, 31);
          else h2 = Math.floor(h2 / 62) ^ Math.imul(h2, 17);
          h >>>= 0;
          h2 >>>= 0;
        }
        if (!used.has(s)) {
          out = s;
          break;
        }
        seed = `${id}:${attempt}`;
      }
    }
    map.set(id, out);
    used.add(out);
    return out;
  };
}
