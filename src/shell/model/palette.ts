// Command palette model (§2.11): prefix parsing, inline search filters, ranking and section merging. Pure.
import type { Conversation } from "../../core/types";

export type PaletteMode = "all" | "messages" | "commands" | "files" | "models" | "prompts";

export interface ParsedPaletteQuery {
  mode: PaletteMode;
  /** query text without the mode prefix and inline filters */
  text: string;
  /** `tag:name` filters (lower-case); only meaningful for conversations */
  tags: string[];
  /** `role:user` or `role:assistant` filter (message search) */
  role?: "user" | "assistant";
  /** `model:<substr>` filter (lower-case) */
  model?: string;
  /** `project:<name>` filter (lower-case) */
  project?: string;
}

export interface PaletteChip {
  label: string;
  prefix: string;
}

/** clickable filter chips under the input (§2.11) */
export const PALETTE_CHIPS: readonly PaletteChip[] = [
  { label: "Messages", prefix: ">" },
  { label: "Commands", prefix: "/" },
  { label: "Files", prefix: "@" },
  { label: "Models", prefix: "m:" },
  { label: "Prompts", prefix: "!" },
  { label: "Tags", prefix: "tag:" },
];

/** clickable inline filter hints shown when searching messages (`>`) */
export const MESSAGE_FILTER_HINTS: readonly PaletteChip[] = [
  { label: "role:user", prefix: "role:user" },
  { label: "role:assistant", prefix: "role:assistant" },
  { label: "model:", prefix: "model:" },
  { label: "project:", prefix: "project:" },
];

const MODE_PREFIXES: readonly [string, PaletteMode][] = [
  [">", "messages"],
  ["/", "commands"],
  ["@", "files"],
  ["!", "prompts"],
];

function splitInlineFilters(
  text: string,
  opts: { allowTags: boolean; allowRole: boolean },
): { tags: string[]; role?: "user" | "assistant"; model?: string; project?: string; text: string } {
  const tags: string[] = [];
  let role: "user" | "assistant" | undefined;
  let model: string | undefined;
  let project: string | undefined;
  const rest: string[] = [];
  for (const part of text.split(/\s+/)) {
    if (!part) continue;
    if (opts.allowTags) {
      const tm = /^tag:(.+)$/i.exec(part);
      if (tm) {
        tags.push(tm[1].toLowerCase());
        continue;
      }
    }
    if (opts.allowRole) {
      const rm = /^role:(user|assistant)$/i.exec(part);
      if (rm) {
        role = rm[1].toLowerCase() as "user" | "assistant";
        continue;
      }
    }
    const mm = /^model:(.+)$/i.exec(part);
    if (mm) {
      model = mm[1].toLowerCase();
      continue;
    }
    const pm = /^project:(.+)$/i.exec(part);
    if (pm) {
      project = pm[1].toLowerCase();
      continue;
    }
    rest.push(part);
  }
  const out: { tags: string[]; role?: "user" | "assistant"; model?: string; project?: string; text: string } = {
    tags,
    text: rest.join(" "),
  };
  if (role) out.role = role;
  if (model) out.model = model;
  if (project) out.project = project;
  return out;
}

export function parsePaletteQuery(raw: string): ParsedPaletteQuery {
  const q = raw.replace(/^\s+/, "");
  for (const [p, mode] of MODE_PREFIXES) {
    if (q.startsWith(p)) {
      const body = q.slice(p.length).trim();
      if (mode === "messages") {
        const f = splitInlineFilters(body, { allowTags: false, allowRole: true });
        return { mode, ...f };
      }
      return { mode, text: body, tags: [] };
    }
  }
  if (/^m:/i.test(q)) return { mode: "models", text: q.slice(2).trim(), tags: [] };
  const f = splitInlineFilters(q, { allowTags: true, allowRole: true });
  return { mode: "all", ...f };
}

/** the prefix of a mode ("" for all) */
export function modePrefix(mode: PaletteMode): string {
  switch (mode) {
    case "messages":
      return ">";
    case "commands":
      return "/";
    case "files":
      return "@";
    case "models":
      return "m:";
    case "prompts":
      return "!";
    default:
      return "";
  }
}

/** clicking a chip: switch the mode prefix (keeping the text), or start a `tag:` filter */
export function applyChip(current: string, prefix: string): string {
  const parsed = parsePaletteQuery(current);
  if (prefix === "tag:") {
    const base = parsed.mode === "all" ? current.trim() : parsed.text;
    if (!base) return "tag:";
    return /^tag:/i.test(base) ? base : `tag:${base}`;
  }
  const text = parsed.mode === "all" ? [...parsed.tags.map((t) => `tag:${t}`), parsed.text].filter(Boolean).join(" ") : parsed.text;
  return `${prefix}${text}`;
}

/** clicking a message filter hint chip: toggles `role:user`/`role:assistant`, or inserts `model:`/`project:` */
export function applyMessageFilter(current: string, token: string): string {
  const trimmed = current.trimStart();
  const body = trimmed.startsWith(">") ? trimmed.slice(1).trim() : trimmed;
  const parts = body ? body.split(/\s+/) : [];
  const roleMatch = /^role:(user|assistant)$/i.exec(token);
  if (roleMatch) {
    const target = roleMatch[1].toLowerCase();
    const hadExact = parts.some((p) => p.toLowerCase() === `role:${target}`);
    const rest = parts.filter((p) => !/^role:(user|assistant)$/i.test(p));
    if (hadExact) return `>${rest.join(" ")}`;
    return `>role:${target}${rest.length ? ` ${rest.join(" ")}` : " "}`;
  }
  // model: or project:
  const key = token.replace(/:$/, "").toLowerCase();
  if (parts.some((p) => p.toLowerCase().startsWith(`${key}:`))) return `>${parts.join(" ")}`;
  return parts.length ? `>${parts.join(" ")} ${key}:` : `>${key}:`;
}

/** resolves matching conversation ids for model/project filters, or undefined when no conv filter is active */
export function filterConvIds(
  convs: Readonly<Record<string, Pick<Conversation, "id" | "model" | "projectId">>>,
  projects: Readonly<Record<string, { name: string }>>,
  filters: { model?: string; project?: string },
): string[] | undefined {
  if (!filters.model && !filters.project) return undefined;
  const mNeedle = filters.model?.toLowerCase();
  const pNeedle = filters.project?.toLowerCase();
  const out: string[] = [];
  for (const id in convs) {
    const c = convs[id];
    if (mNeedle && !(c.model ?? "").toLowerCase().includes(mNeedle)) continue;
    if (pNeedle) {
      const pName = c.projectId ? projects[c.projectId]?.name : undefined;
      if (!pName || !pName.toLowerCase().includes(pNeedle)) continue;
    }
    out.push(c.id);
  }
  return out;
}

export type SectionId = "needs-you" | "recent" | "conversations" | "messages" | "commands" | "models" | "files" | "prompts" | "assistants";

export const SECTION_ORDER: readonly SectionId[] = ["needs-you", "recent", "conversations", "messages", "commands", "models", "files", "prompts", "assistants"];

export const SECTION_TITLES: Record<SectionId, string> = {
  "needs-you": "Needs you",
  recent: "Recent",
  conversations: "Conversations",
  messages: "Messages",
  commands: "Commands",
  models: "Models",
  files: "Files",
  prompts: "Prompts",
  assistants: "Assistants",
};

/** which sections a query shows */
export function sectionsFor(p: ParsedPaletteQuery): SectionId[] {
  switch (p.mode) {
    case "messages":
      return ["messages"];
    case "commands":
      return ["commands"];
    case "files":
      return ["files"];
    case "models":
      return ["models"];
    case "prompts":
      return ["prompts"];
    default:
      if (p.tags.length || p.model || p.project) return ["conversations"];
      if (!p.text) return ["needs-you", "recent", "commands", "assistants"];
      return ["needs-you", "conversations", "commands", "assistants"];
  }
}

/** up to 6 items per section before typing, 20 after */
export function sectionCap(typed: boolean): number {
  return typed ? 20 : 6;
}

export interface Ranked<T> {
  item: T;
  score: number;
}

/**
 * Fuzzy ranking over several fields (first field = primary: full weight; later fields 0.8). Items without a match are
 * dropped; with an empty query the input order is kept. Ties keep input order.
 */
export function rankFuzzy<T>(items: readonly T[], query: string, fields: (t: T) => (string | undefined)[], score: (q: string, text: string) => number | null): Ranked<T>[] {
  const q = query.trim();
  if (!q) return items.map((item) => ({ item, score: 0 }));
  const out: (Ranked<T> & { i: number })[] = [];
  items.forEach((item, i) => {
    let best: number | null = null;
    fields(item).forEach((f, fi) => {
      if (!f) return;
      const s = score(q, f);
      if (s === null) return;
      const w = fi === 0 ? s : s * 0.8;
      if (best === null || w > best) best = w;
    });
    if (best !== null) out.push({ item, score: best, i });
  });
  out.sort((a, b) => b.score - a.score || a.i - b.i);
  return out.map(({ item, score: s }) => ({ item, score: s }));
}

export interface PaletteItemBase {
  /** unique within the palette; also the de-duplication key across sections (e.g. "conv:<id>") */
  key: string;
}

export interface PaletteSection<T> {
  id: SectionId;
  title: string;
  items: T[];
}

/**
 * Merge per-section results in SECTION_ORDER: each item appears once (first section wins, so a conversation in
 * "Needs you" is not repeated under "Recent"/"Conversations"), each section is capped, empty sections are dropped.
 */
export function buildSections<T extends PaletteItemBase>(input: Partial<Record<SectionId, readonly T[]>>, typed: boolean, capOverride?: Partial<Record<SectionId, number>>): PaletteSection<T>[] {
  const seen = new Set<string>();
  const out: PaletteSection<T>[] = [];
  for (const id of SECTION_ORDER) {
    const list = input[id];
    if (!list || !list.length) continue;
    const cap = capOverride?.[id] ?? sectionCap(typed);
    const items: T[] = [];
    for (const it of list) {
      if (items.length >= cap) break;
      if (seen.has(it.key)) continue;
      seen.add(it.key);
      items.push(it);
    }
    if (items.length) out.push({ id, title: SECTION_TITLES[id], items });
  }
  return out;
}

export function flattenSections<T>(sections: readonly PaletteSection<T>[]): T[] {
  const out: T[] = [];
  for (const s of sections) out.push(...s.items);
  return out;
}

/** empty-result copy */
export function emptyText(p: ParsedPaletteQuery, raw: string): string {
  switch (p.mode) {
    case "messages":
      return p.text ? `No messages contain "${p.text}"` : "Type to search message contents";
    case "commands":
      return p.text ? `No commands match "${p.text}"` : "No commands";
    case "files":
      return p.text ? `No files match "${p.text}"` : "Type a file name";
    case "models":
      return p.text ? `No models match "${p.text}"` : "No models available";
    case "prompts":
      return p.text ? `No prompts match "${p.text}"` : "No saved prompts yet";
    default: {
      const q = raw.trim();
      if (p.tags.length && !p.text && !p.model && !p.project) return `No chats tagged ${p.tags.map((t) => `"${t}"`).join(", ")}`;
      if ((p.model || p.project) && !p.text) return "No chats match the current filters";
      return q ? `No chats match '${p.text || q}'. Search message contents with >${p.text || q}` : "Nothing here yet";
    }
  }
}

/** next index for ↑/↓ with wrap-around */
export function moveIndex(current: number, count: number, dir: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0) return dir === 1 ? 0 : count - 1;
  return (current + dir + count) % count;
}
