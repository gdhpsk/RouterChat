// Prompt library helpers (pure apart from the registry lookup default): shortcut validation, filtering, tags.
import type { PromptTemplate } from "../core/types";
import { parseTemplate } from "../core/templates";
import { findSlash } from "../ui/registry/commands";

/** Command id of a template's insert command (`prompt.insert.<id>`, §4.6.2). */
export function promptCommandId(id: string): string {
  return `prompt.insert.${id}`;
}

export function isPromptCommandId(id: string): boolean {
  return id.startsWith("prompt.insert.");
}

/**
 * Slash names that other packages register (§4.6.2). They are always treated as taken, even before the owning
 * package has registered them, so a template registered early can never block e.g. the engine's `/review`.
 */
export const RESERVED_SLASH_NAMES: ReadonlySet<string> = new Set([
  // P09
  "help", "folder", "settings",
  // P08
  "compact", "clear", "new", "init", "review", "summarize", "mode", "plan", "cost", "remember",
  // P11
  "model", "web", "computer", "mcp", "image",
  // P15, P16
  "params", "remote",
]);

/** Same character rule as the command registry: letter/digit first, then letters, digits, `_`, `.`, `-`. */
const SLASH_NAME = /^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u;
export const MAX_SHORTCUT_LENGTH = 32;

/** "/Commit " → "commit" */
export function normalizeShortcut(raw: string | undefined | null): string {
  return (raw ?? "").trim().replace(/^\/+/, "").trim().toLowerCase();
}

export function isValidShortcutSyntax(name: string): boolean {
  return name.length > 0 && name.length <= MAX_SHORTCUT_LENGTH && SLASH_NAME.test(name);
}

/** Looks up the command currently owning a slash name (defaults to the live registry). */
export type SlashLookup = (name: string) => { id: string; title: string } | undefined;

/**
 * Validates a template shortcut for the editor. Returns an error message, or null when the shortcut is
 * acceptable (an empty shortcut is acceptable: the template simply has no slash command).
 * `promptId` is the template being edited (its own registration never counts as a collision).
 */
export function validateShortcut(raw: string, promptId: string | null, lookup: SlashLookup = findSlash): string | null {
  const name = normalizeShortcut(raw);
  if (!name) return null;
  if (/\s/.test(name)) return "Use one word without spaces";
  if (name.length > MAX_SHORTCUT_LENGTH) return `Keep it under ${MAX_SHORTCUT_LENGTH} characters`;
  if (!SLASH_NAME.test(name)) return "Use letters, digits, - _ or . and start with a letter or digit";
  const owner = lookup(name);
  if (owner && (!promptId || owner.id !== promptCommandId(promptId))) {
    if (isPromptCommandId(owner.id)) return `/${name} is already used by the prompt "${owner.title.replace(/^Insert prompt: /, "")}"`;
    return `/${name} is already a command`;
  }
  if (!owner && RESERVED_SLASH_NAMES.has(name)) return `/${name} is already a command`;
  return null;
}

/** Shortcuts used by other templates (lower-case), for a duplicate check that does not depend on the registry. */
export function shortcutTakenByPrompt(raw: string, promptId: string | null, prompts: Iterable<PromptTemplate>): PromptTemplate | undefined {
  const name = normalizeShortcut(raw);
  if (!name) return undefined;
  for (const p of prompts) {
    if (p.id !== promptId && normalizeShortcut(p.shortcut) === name) return p;
  }
  return undefined;
}

/* ───────────────────────── tags and filtering */

export function normalizeTag(t: string): string {
  return t.trim().replace(/^#/, "").replace(/\s+/g, " ").slice(0, 40);
}

/** Unique tags (case-insensitive, first spelling wins) with counts, sorted by count then name. */
export function collectTags(prompts: Iterable<PromptTemplate>): { tag: string; count: number }[] {
  const map = new Map<string, { tag: string; count: number }>();
  for (const p of prompts) {
    const seen = new Set<string>();
    for (const raw of p.tags) {
      const tag = normalizeTag(raw);
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const e = map.get(key);
      if (e) e.count++;
      else map.set(key, { tag, count: 1 });
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export type PromptSort = "recent" | "name" | "used";

export interface PromptFilter {
  query?: string;
  /** a single tag (case-insensitive); null/undefined = all */
  tag?: string | null;
  sort?: PromptSort;
}

function hasTag(p: PromptTemplate, tag: string): boolean {
  const t = tag.toLowerCase();
  return p.tags.some((x) => normalizeTag(x).toLowerCase() === t);
}

/**
 * Score of a template for a query: every whitespace-separated term must occur (case-insensitive) somewhere in the
 * name, shortcut, tags, description or body. Name hits rank above tag/description hits, which rank above body hits.
 * Returns null when the template does not match.
 */
export function promptMatchScore(p: PromptTemplate, query: string): number | null {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return 0;
  const name = p.name.toLowerCase();
  const shortcut = p.shortcut ? `/${normalizeShortcut(p.shortcut)}` : "";
  const meta = `${p.tags.join(" ")} ${p.description ?? ""}`.toLowerCase();
  const body = p.body.toLowerCase();
  let score = 0;
  for (const t of terms) {
    const bare = t.replace(/^\//, "");
    if (name.startsWith(t)) score += 40;
    else if (name.includes(t)) score += 30;
    else if (shortcut && (shortcut === t || shortcut.slice(1).startsWith(bare))) score += 35;
    else if (meta.includes(t)) score += 15;
    else if (body.includes(t)) score += 5;
    else return null;
  }
  return score;
}

export function sortPrompts(list: PromptTemplate[], sort: PromptSort = "recent"): PromptTemplate[] {
  const out = [...list];
  if (sort === "name") out.sort((a, b) => a.name.localeCompare(b.name));
  else if (sort === "used") out.sort((a, b) => (b.useCount ?? 0) - (a.useCount ?? 0) || a.name.localeCompare(b.name));
  else out.sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || b.updatedAt - a.updatedAt || a.name.localeCompare(b.name));
  return out;
}

/** Tag filter, then query filter (ranked by match quality when a query is given), else the chosen sort. */
export function filterPrompts(list: Iterable<PromptTemplate>, f: PromptFilter = {}): PromptTemplate[] {
  let items = [...list];
  if (f.tag) items = items.filter((p) => hasTag(p, f.tag as string));
  const q = (f.query ?? "").trim();
  const sorted = sortPrompts(items, f.sort);
  if (!q) return sorted;
  const scored: { p: PromptTemplate; s: number; i: number }[] = [];
  sorted.forEach((p, i) => {
    const s = promptMatchScore(p, q);
    if (s !== null) scored.push({ p, s, i });
  });
  scored.sort((a, b) => b.s - a.s || a.i - b.i);
  return scored.map((x) => x.p);
}

/* ───────────────────────── slash arguments */

const TOKEN = /\{\{\s*([^{}]+?)\s*\}\}/g;

function tokenName(inner: string): string {
  const cut = inner.search(/[|:]/);
  return (cut >= 0 ? inner.slice(0, cut) : inner).trim().toLowerCase();
}

/**
 * `/commit fix the login bug`: the argument fills the template's first non-built-in variable (all its occurrences);
 * a template without variables gets the argument appended on a new paragraph. Other variables stay for the fill form.
 */
export function applySlashArgument(body: string, arg: string): string {
  const text = arg.trim();
  if (!text) return body;
  const first = parseTemplate(body).find((v) => !v.builtin);
  if (!first) return `${body.replace(/\s+$/, "")}\n\n${text}`;
  const key = first.name.toLowerCase();
  return body.replace(TOKEN, (whole, inner: string) => (tokenName(inner) === key ? text : whole));
}

/** One-line summary for rows: description, else the first non-empty body line. */
export function promptSummary(p: PromptTemplate, max = 140): string {
  const src = p.description?.trim() || p.body.split("\n").find((l) => l.trim())?.trim() || "";
  return src.length > max ? `${src.slice(0, max - 1)}…` : src;
}
