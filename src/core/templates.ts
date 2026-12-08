// Prompt templates (P01, pure): {{var}}, {{var:default}}, {{var|a|b}}, {{clipboard}}, {{date}}, {{selection}}.
import { localDay } from "./format";

export interface TemplateVar {
  name: string;
  default?: string;
  options?: string[];
  builtin?: "clipboard" | "date" | "selection";
}

const TOKEN = /\{\{\s*([^{}]+?)\s*\}\}/g;
const BUILTINS = new Set(["clipboard", "date", "selection"]);

interface Parsed {
  name: string;
  default?: string;
  options?: string[];
}

function parseToken(inner: string): Parsed | null {
  const bar = inner.indexOf("|");
  const colon = inner.indexOf(":");
  if (bar >= 0 && (colon < 0 || bar < colon)) {
    const parts = inner.split("|").map((s) => s.trim());
    const name = parts.shift() ?? "";
    if (!name) return null;
    const options = parts.filter((s) => s.length > 0);
    return options.length ? { name, options } : { name };
  }
  if (colon >= 0) {
    const name = inner.slice(0, colon).trim();
    if (!name) return null;
    return { name, default: inner.slice(colon + 1).trim() };
  }
  const name = inner.trim();
  return name ? { name } : null;
}

/** Variables in order of first appearance (each name once; the first occurrence's default/options win). */
export function parseTemplate(body: string): TemplateVar[] {
  const out: TemplateVar[] = [];
  const seen = new Map<string, TemplateVar>();
  for (const m of body.matchAll(TOKEN)) {
    const t = parseToken(m[1]);
    if (!t) continue;
    const key = t.name.toLowerCase();
    const existing = seen.get(key);
    if (existing) {
      if (existing.default === undefined && t.default !== undefined) existing.default = t.default;
      if (!existing.options && t.options) existing.options = t.options;
      continue;
    }
    const v: TemplateVar = { name: t.name };
    if (BUILTINS.has(key)) v.builtin = key as TemplateVar["builtin"];
    if (t.default !== undefined) v.default = t.default;
    if (t.options) v.options = t.options;
    seen.set(key, v);
    out.push(v);
  }
  return out;
}

/**
 * Replace every token. Lookup order: values[name] → the token's default → first option → "".
 * `{{date}}` falls back to today's local date (YYYY-MM-DD); `{{clipboard}}`/`{{selection}}` must be supplied by the caller.
 */
export function fillTemplate(body: string, values: Record<string, string>): string {
  const lower = new Map<string, string>();
  for (const [k, v] of Object.entries(values)) lower.set(k.toLowerCase(), v);
  return body.replace(TOKEN, (whole, inner: string) => {
    const t = parseToken(inner);
    if (!t) return whole;
    const key = t.name.toLowerCase();
    const given = Object.prototype.hasOwnProperty.call(values, t.name) ? values[t.name] : lower.get(key);
    if (given !== undefined) return given;
    if (t.default !== undefined) return t.default;
    if (t.options?.length) return t.options[0];
    if (key === "date") return localDay();
    return "";
  });
}

/** True when the body contains at least one variable that needs a fill form. */
export function hasTemplateVars(body: string): boolean {
  return parseTemplate(body).some((v) => v.builtin !== "date");
}
