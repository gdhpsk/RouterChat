// Assistant and prompt import/export (pure). Exports never contain keys; imports are validated field by field,
// unknown fields are stripped and malformed items are rejected with a reason.
import type { AgentMode, Assistant, ChatTools, ParamState, PromptTemplate } from "../core/types";
import { normalizeParamState } from "../params/state";
import { isValidShortcutSyntax, normalizeShortcut, normalizeTag } from "./prompts";

export const ASSISTANTS_FORMAT = "routerchat-assistants";
export const PROMPTS_FORMAT = "routerchat-prompts";
export const LIBRARY_FILE_VERSION = 1;

/** Largest file accepted by the importers (characters of JSON). */
export const MAX_IMPORT_CHARS = 5_000_000;
export const MAX_IMPORT_ITEMS = 500;

const AGENT_MODES: readonly AgentMode[] = ["plan", "read-only", "ask", "auto-edit", "full"];
const MAX_NAME = 120;
const MAX_TEXT = 200_000;
const MAX_STARTERS = 8;

export interface ImportResult<T> {
  items: T[];
  /** one line per rejected item, or a single line when the whole file is unusable */
  errors: string[];
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

class Malformed extends Error {}

function str(o: Obj, key: string, opts: { required?: boolean; max?: number; label?: string } = {}): string | undefined {
  const v = o[key];
  const label = opts.label ?? key;
  if (v === undefined || v === null) {
    if (opts.required) throw new Malformed(`"${label}" is missing`);
    return undefined;
  }
  if (typeof v !== "string") throw new Malformed(`"${label}" must be text`);
  if (opts.max !== undefined && v.length > opts.max) throw new Malformed(`"${label}" is too long`);
  return v;
}

function bool(o: Obj, key: string, label = key): boolean | undefined {
  const v = o[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new Malformed(`"${label}" must be true or false`);
  return v;
}

/* ───────────────────────── secrets */

const SECRET_KEY = /(api[-_]?key|apikey|secret|token|password|passwd|authorization|bearer|credential|cookie|x-api-key)/i;

function stripSecretsDeep(v: unknown, depth = 0): unknown {
  if (depth > 20) return undefined;
  if (Array.isArray(v)) return v.map((x) => stripSecretsDeep(x, depth + 1));
  if (isObj(v)) {
    const out: Obj = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) continue;
      out[k] = stripSecretsDeep(x, depth + 1);
    }
    return out;
  }
  return v;
}

/** Removes credential-looking fields from the free-form extra body JSON (keys are never exported). */
export function stripSecretsFromExtraBody(extraBody: string): string {
  const t = extraBody.trim();
  if (!t) return extraBody;
  try {
    const parsed: unknown = JSON.parse(t);
    if (!isObj(parsed)) return extraBody;
    const cleaned = stripSecretsDeep(parsed) as Obj;
    if (Object.keys(cleaned).length === Object.keys(parsed).length && JSON.stringify(cleaned) === JSON.stringify(parsed)) return extraBody;
    return JSON.stringify(cleaned, null, 2);
  } catch {
    // not JSON (the user is mid-edit); drop it if it looks like it carries a secret
    return SECRET_KEY.test(t) ? "" : extraBody;
  }
}

function sanitizeParamsValues(values: Obj): Obj {
  return stripSecretsDeep(values) as Obj;
}

/* ───────────────────────── assistants */

function parseParams(v: unknown): ParamState | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObj(v)) throw new Malformed(`"params" must be an object`);
  if (v.enabled !== undefined && !isObj(v.enabled)) throw new Malformed(`"params.enabled" must be an object`);
  if (v.values !== undefined && !isObj(v.values)) throw new Malformed(`"params.values" must be an object`);
  if (v.extraBody !== undefined && typeof v.extraBody !== "string") throw new Malformed(`"params.extraBody" must be text`);
  const enabled: Record<string, boolean> = {};
  if (isObj(v.enabled)) {
    for (const [k, x] of Object.entries(v.enabled)) {
      if (typeof x !== "boolean") throw new Malformed(`"params.enabled.${k}" must be true or false`);
      enabled[k] = x;
    }
  }
  const p = normalizeParamState({
    enabled,
    values: isObj(v.values) ? sanitizeParamsValues(v.values) : {},
    ...(typeof v.extraBody === "string" ? { extraBody: stripSecretsFromExtraBody(v.extraBody) } : {}),
  });
  return p;
}

function parseTools(v: unknown): Partial<ChatTools> | undefined {
  if (v === undefined || v === null) return undefined;
  if (!isObj(v)) throw new Malformed(`"tools" must be an object`);
  const out: Partial<ChatTools> = {};
  const web = bool(v, "web", "tools.web");
  const computer = bool(v, "computer", "tools.computer");
  if (web !== undefined) out.web = web;
  if (computer !== undefined) out.computer = computer;
  const c = v.connectors;
  if (c !== undefined && c !== null) {
    if (c === "all") out.connectors = "all";
    else if (Array.isArray(c) && c.every((x) => typeof x === "string")) out.connectors = [...new Set(c as string[])].slice(0, 100);
    else throw new Malformed(`"tools.connectors" must be "all" or a list of connector ids`);
  }
  return Object.keys(out).length ? out : undefined;
}

/** Bare legacy ids (v0.3 presets) become OpenRouter refs. */
export function normalizeModelRef(m: string): string {
  const t = m.trim();
  if (!t) return t;
  const colon = t.indexOf(":");
  const slash = t.indexOf("/");
  // "openai/gpt-4o:free" is an OpenRouter id (colon after the slash), not a provider ref
  if (colon > 0 && (slash < 0 || colon < slash) && /^[a-z0-9-]{1,32}$/.test(t.slice(0, colon))) return t;
  return `openrouter:${t}`;
}

/**
 * Validates one assistant from an import file. Accepts v1 assistant objects and v0.3 presets
 * (`systemPrompt` → instructions, bare model ids → `openrouter:` refs). Unknown fields are dropped;
 * ids, timestamps and the built-in flag are never taken from the file.
 */
export function sanitizeAssistant(raw: unknown, ctx: { id: string; now: number }): Assistant {
  if (!isObj(raw)) throw new Malformed("not an object");
  const name = str(raw, "name", { required: true, max: 10_000 })!.trim();
  if (!name) throw new Malformed(`"name" is empty`);
  const emoji = str(raw, "emoji", { max: 64 })?.trim();
  const color = str(raw, "color", { max: 64 })?.trim();
  const description = str(raw, "description", { max: MAX_TEXT }) ?? "";
  const model = str(raw, "model", { max: 400 })?.trim();
  const instructions = str(raw, "instructions", { max: MAX_TEXT }) ?? str(raw, "systemPrompt", { max: MAX_TEXT }) ?? "";
  const agentModeRaw = str(raw, "agentMode");
  if (agentModeRaw !== undefined && !AGENT_MODES.includes(agentModeRaw as AgentMode)) throw new Malformed(`"agentMode" must be one of ${AGENT_MODES.join(", ")}`);
  let starters: string[] = [];
  if (raw.starters !== undefined && raw.starters !== null) {
    if (!Array.isArray(raw.starters) || !raw.starters.every((s) => typeof s === "string")) throw new Malformed(`"starters" must be a list of text`);
    starters = (raw.starters as string[]).map((s) => s.trim().slice(0, 500)).filter(Boolean).slice(0, MAX_STARTERS);
  }
  const params = parseParams(raw.params);
  const tools = parseTools(raw.tools);

  const a: Assistant = {
    id: ctx.id,
    name: name.slice(0, MAX_NAME),
    emoji: emoji ? [...emoji].slice(0, 8).join("") : "🤖",
    description: description.trim(),
    instructions,
    starters,
    createdAt: ctx.now,
    updatedAt: ctx.now,
  };
  if (color && /^(#[0-9a-f]{3,8}|[a-z]{3,20})$/i.test(color)) a.color = color;
  if (model) a.model = normalizeModelRef(model);
  if (params) a.params = params;
  if (tools) a.tools = tools;
  if (agentModeRaw) a.agentMode = agentModeRaw as AgentMode;
  return a;
}

/** The list inside an import file: `{format, assistants}`, a v2 backup (`assistants`), a v1 settings blob (`presets`), a bare array or one object. */
function itemsOf(parsed: unknown, key: "assistants" | "prompts", format: string): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (!isObj(parsed)) return null;
  if (typeof parsed.format === "string" && parsed.format !== format && parsed.format !== "routerchat-backup") return null;
  if (Array.isArray(parsed[key])) return parsed[key] as unknown[];
  if (key === "assistants" && Array.isArray(parsed.presets)) return parsed.presets as unknown[];
  // v0.3 full export: { app: "RouterChat", version: 1, settings: { presets } }
  if (key === "assistants" && isObj(parsed.settings) && Array.isArray(parsed.settings.presets)) return parsed.settings.presets as unknown[];
  // a single exported item
  if (typeof parsed.name === "string") return [parsed];
  return null;
}

function parseJson(input: string | unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  if (typeof input !== "string") return { ok: true, value: input };
  if (input.length > MAX_IMPORT_CHARS) return { ok: false, error: "The file is too large (over 5 MB)." };
  try {
    return { ok: true, value: JSON.parse(input.replace(/^﻿/, "")) };
  } catch {
    return { ok: false, error: "The file is not valid JSON." };
  }
}

function importList<T>(
  input: string | unknown,
  key: "assistants" | "prompts",
  format: string,
  noun: string,
  sanitize: (raw: unknown, ctx: { id: string; now: number }) => T,
  opts: { now?: number; newId?: () => string },
): ImportResult<T> {
  const parsed = parseJson(input);
  if (!parsed.ok) return { items: [], errors: [parsed.error] };
  const list = itemsOf(parsed.value, key, format);
  if (!list) return { items: [], errors: [`This is not a RouterChat ${noun} file.`] };
  const now = opts.now ?? Date.now();
  const newId = opts.newId ?? (() => crypto.randomUUID());
  const items: T[] = [];
  const errors: string[] = [];
  list.slice(0, MAX_IMPORT_ITEMS).forEach((raw, i) => {
    try {
      items.push(sanitize(raw, { id: newId(), now }));
    } catch (e) {
      const name = isObj(raw) && typeof raw.name === "string" && raw.name.trim() ? ` ("${raw.name.trim().slice(0, 40)}")` : "";
      errors.push(`Item ${i + 1}${name}: ${e instanceof Malformed ? e.message : "could not be read"}`);
    }
  });
  if (list.length > MAX_IMPORT_ITEMS) errors.push(`Only the first ${MAX_IMPORT_ITEMS} items were read.`);
  return { items, errors };
}

export function parseAssistantsImport(input: string | unknown, opts: { now?: number; newId?: () => string } = {}): ImportResult<Assistant> {
  return importList(input, "assistants", ASSISTANTS_FORMAT, "assistants", sanitizeAssistant, opts);
}

/** Export shape of one assistant: no id/builtIn/timestamps, no secrets. */
export function exportableAssistant(a: Assistant): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: a.name,
    emoji: a.emoji,
    description: a.description,
    instructions: a.instructions,
    starters: [...a.starters],
  };
  if (a.color) out.color = a.color;
  if (a.model) out.model = a.model;
  if (a.agentMode) out.agentMode = a.agentMode;
  if (a.tools) out.tools = { ...a.tools, ...(Array.isArray(a.tools.connectors) ? { connectors: [...a.tools.connectors] } : {}) };
  if (a.params) {
    out.params = {
      enabled: { ...a.params.enabled },
      values: sanitizeParamsValues(JSON.parse(JSON.stringify(a.params.values ?? {})) as Obj),
      extraBody: stripSecretsFromExtraBody(a.params.extraBody ?? ""),
    };
  }
  return out;
}

export function exportAssistants(list: Assistant[], now = Date.now()): string {
  return JSON.stringify(
    { format: ASSISTANTS_FORMAT, version: LIBRARY_FILE_VERSION, exportedAt: new Date(now).toISOString(), assistants: list.map(exportableAssistant) },
    null,
    2,
  );
}

/* ───────────────────────── prompts */

export function sanitizePrompt(raw: unknown, ctx: { id: string; now: number }): PromptTemplate {
  if (!isObj(raw)) throw new Malformed("not an object");
  const name = str(raw, "name", { required: true, max: 10_000 })!.trim();
  if (!name) throw new Malformed(`"name" is empty`);
  const body = str(raw, "body", { required: true, max: MAX_TEXT })!;
  if (!body.trim()) throw new Malformed(`"body" is empty`);
  const description = str(raw, "description", { max: MAX_TEXT })?.trim();
  let tags: string[] = [];
  if (raw.tags !== undefined && raw.tags !== null) {
    if (!Array.isArray(raw.tags) || !raw.tags.every((t) => typeof t === "string")) throw new Malformed(`"tags" must be a list of text`);
    const seen = new Set<string>();
    for (const t of raw.tags as string[]) {
      const n = normalizeTag(t);
      if (n && !seen.has(n.toLowerCase())) {
        seen.add(n.toLowerCase());
        tags.push(n);
      }
    }
    tags = tags.slice(0, 20);
  }
  const shortcutRaw = str(raw, "shortcut", { max: 200 });
  const p: PromptTemplate = { id: ctx.id, name: name.slice(0, MAX_NAME), body, tags, createdAt: ctx.now, updatedAt: ctx.now };
  if (description) p.description = description;
  const sc = normalizeShortcut(shortcutRaw);
  // an unusable shortcut is dropped (the template itself is fine); collisions are handled at registration
  if (sc && isValidShortcutSyntax(sc)) p.shortcut = sc;
  return p;
}

export function parsePromptsImport(input: string | unknown, opts: { now?: number; newId?: () => string } = {}): ImportResult<PromptTemplate> {
  return importList(input, "prompts", PROMPTS_FORMAT, "prompts", sanitizePrompt, opts);
}

export function exportablePrompt(p: PromptTemplate): Record<string, unknown> {
  const out: Record<string, unknown> = { name: p.name, body: p.body, tags: [...p.tags] };
  if (p.description) out.description = p.description;
  if (p.shortcut) out.shortcut = p.shortcut;
  return out;
}

export function exportPrompts(list: PromptTemplate[], now = Date.now()): string {
  return JSON.stringify(
    { format: PROMPTS_FORMAT, version: LIBRARY_FILE_VERSION, exportedAt: new Date(now).toISOString(), prompts: list.map(exportablePrompt) },
    null,
    2,
  );
}
