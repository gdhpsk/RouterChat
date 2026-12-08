// ParamState helpers (port of legacy src/params.ts).
import type { ParamState } from "../core/types";
import { DEFAULT_ON, PARAMS, RETIRED_KEYS, type ParamSpec } from "./schema";

export class ParamError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParamError";
  }
}

export function defaultParamState(): ParamState {
  const enabled: Record<string, boolean> = {};
  const values: Record<string, unknown> = {};
  for (const p of PARAMS) {
    enabled[p.key] = DEFAULT_ON.has(p.key);
    values[p.key] = cloneValue(p.default);
  }
  return { enabled, values, extraBody: "{\n  \n}" };
}

function cloneValue(v: unknown): unknown {
  if (Array.isArray(v)) return [...v];
  if (v && typeof v === "object") return JSON.parse(JSON.stringify(v));
  return v;
}

/** Make sure a stored ParamState has every current param (forward-compat) and current value shapes. */
export function normalizeParamState(s: Partial<ParamState> | undefined | null): ParamState {
  const base = defaultParamState();
  if (!s) return base;
  const values: Record<string, unknown> = { ...base.values, ...(isPlainObject(s.values) ? s.values : {}) };
  const enabled: Record<string, boolean> = { ...base.enabled };
  if (isPlainObject(s.enabled)) {
    for (const [k, v] of Object.entries(s.enabled)) enabled[k] = v === true;
  }
  for (const p of PARAMS) {
    // list values used to be stored as newline/comma text
    if ((p.kind === "list" || p.kind === "multiselect") && !Array.isArray(values[p.key])) values[p.key] = toList(values[p.key], p.key === "stop");
  }
  for (const k of RETIRED_KEYS) {
    delete enabled[k];
    delete values[k];
  }
  return {
    enabled,
    values,
    extraBody: typeof s.extraBody === "string" ? s.extraBody : base.extraBody,
  };
}

export function cloneParams(s: ParamState): ParamState {
  return JSON.parse(JSON.stringify(s)) as ParamState;
}

/** Count of enabled params (excluding the always-on defaults) for UI badges. */
export function countActive(state: ParamState): number {
  return PARAMS.filter((p) => state.enabled[p.key] && !DEFAULT_ON.has(p.key)).length;
}

export function toList(v: unknown, linesOnly = false): string[] {
  if (Array.isArray(v)) return v.map(String).filter((s) => s.length > 0);
  return String(v ?? "")
    .split(linesOnly ? /\r?\n/ : /\r?\n|,/)
    .map((s) => (linesOnly ? s : s.trim()))
    .filter(Boolean);
}

function parseJsonish(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const s = raw.trim();
  if (!/^[[{"]/.test(s)) return s;
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}

/** Converts a raw UI value to the spec's value type. Throws ParamError on invalid input. */
export function coerceValue(spec: ParamSpec, raw: unknown): unknown {
  switch (spec.kind) {
    case "number": {
      const n = typeof raw === "number" ? raw : parseFloat(String(raw));
      if (!Number.isFinite(n)) throw new ParamError(`${spec.label}: not a number`);
      return n;
    }
    case "int": {
      const n = typeof raw === "number" ? raw : parseInt(String(raw), 10);
      if (!Number.isFinite(n)) throw new ParamError(`${spec.label}: not an integer`);
      return Math.round(n);
    }
    case "bool":
      return !!raw;
    case "list":
      if (spec.key === "stop") return toList(raw, true).map((s) => s.replace(/\\n/g, "\n").replace(/\\t/g, "\t"));
      return toList(raw);
    case "multiselect":
      return toList(raw);
    case "select":
      return spec.jsonish ? parseJsonish(raw) : raw;
    case "json":
      if (typeof raw !== "string") return raw;
      try {
        return JSON.parse(raw);
      } catch (e) {
        throw new ParamError(`${spec.label}: invalid JSON — ${(e as Error).message}`);
      }
    default:
      return raw;
  }
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Sets a nested value, creating plain objects along the path. */
export function setPath(obj: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < path.length - 1; i++) {
    const k = path[i];
    const next = cur[k];
    if (!isPlainObject(next)) cur[k] = {};
    cur = cur[k] as Record<string, unknown>;
  }
  cur[path[path.length - 1]] = value;
}

/** Deep merge: objects merge recursively, everything else (incl. arrays) replaces. `null` deletes. Mutates and returns target. */
export function deepMerge(target: Record<string, unknown>, src: Record<string, unknown>): Record<string, unknown> {
  for (const [k, v] of Object.entries(src)) {
    if (v === null) delete target[k];
    else if (isPlainObject(v) && isPlainObject(target[k])) deepMerge(target[k] as Record<string, unknown>, v);
    else target[k] = isPlainObject(v) ? deepMerge({}, v) : v;
  }
  return target;
}

/** Parses the free-form extra body JSON. Empty → {}. Throws ParamError for invalid JSON or non-objects. */
export function parseExtraBody(text: string): Record<string, unknown> {
  const t = (text ?? "").trim();
  if (!t) return {};
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch (e) {
    throw new ParamError(`Extra body: invalid JSON — ${(e as Error).message}`);
  }
  if (!isPlainObject(v)) throw new ParamError("Extra body must be a JSON object");
  return v;
}
