// Slash menu items: registry commands with `slash` metadata plus prompt templates that are not already
// slash commands (pure; the caller passes the registry snapshot and the prompt list).
import type { ConvMode, PromptTemplate } from "../../core/types";
import { fuzzyScore } from "../../ui/fuzzy";

/** The part of a CommandDef the slash menu needs (structural, so tests need no registry). */
export interface SlashCommandLike {
  id: string;
  title: string;
  slash?: { name: string; hint: string; args?: string; modes?: ("chat" | "workspace")[] };
}

export interface SlashItem {
  kind: "command" | "prompt";
  /** command id or template id */
  id: string;
  /** shown after "/" (commands) or as the template name (prompts) */
  name: string;
  hint: string;
  args?: string;
  group: "Commands" | "Prompts";
}

const norm = (s: string) => s.trim().replace(/^\//, "").toLowerCase();

/**
 * Builds the slash menu for a conversation mode.
 * - Commands: every registered command with `slash` whose `modes` include `mode` (or has no modes).
 * - Prompts: templates that are NOT reachable as a slash command. A template with a shortcut normally is (P14
 *   registers it), so it is listed only when no slash command for that shortcut belongs to the template
 *   (e.g. the shortcut was rejected because it collides with `/model`). No template is listed twice.
 */
export function buildSlashItems(commands: readonly SlashCommandLike[], prompts: readonly PromptTemplate[], mode: ConvMode): SlashItem[] {
  const cmds: SlashItem[] = [];
  const slashOwner = new Map<string, string>();
  for (const c of commands) {
    if (!c.slash) continue;
    const name = norm(c.slash.name);
    if (!name || slashOwner.has(name)) continue;
    slashOwner.set(name, c.id);
    if (c.slash.modes && c.slash.modes.length && !c.slash.modes.includes(mode)) continue;
    const item: SlashItem = { kind: "command", id: c.id, name, hint: c.slash.hint || c.title, group: "Commands" };
    if (c.slash.args) item.args = c.slash.args;
    cmds.push(item);
  }
  cmds.sort((a, b) => a.name.localeCompare(b.name));
  const promptItems: SlashItem[] = [];
  const sorted = [...prompts].sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0) || a.name.localeCompare(b.name));
  for (const t of sorted) {
    const sc = t.shortcut ? norm(t.shortcut) : "";
    if (sc) {
      const owner = slashOwner.get(sc);
      // the template's own slash command already lists it
      if (owner && owner.includes(t.id)) continue;
    }
    promptItems.push({ kind: "prompt", id: t.id, name: t.name, hint: t.description || firstLine(t.body), group: "Prompts" });
  }
  return [...cmds, ...promptItems];
}

function firstLine(s: string): string {
  const line = s.split(/\r?\n/).find((l) => l.trim()) ?? "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

/**
 * Filters by the text typed after "/". Commands whose name starts with the query come first, then fuzzy
 * matches (name, then hint); prompts are matched by name. Group order (Commands, Prompts) is kept.
 */
export function filterSlashItems(items: readonly SlashItem[], query: string, limit = 50): SlashItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return items.slice(0, limit);
  const scored: { it: SlashItem; s: number; i: number }[] = [];
  items.forEach((it, i) => {
    const name = it.name.toLowerCase();
    let s: number | null = null;
    if (name === q) s = 10_000;
    else if (name.startsWith(q)) s = 5_000 - name.length;
    else {
      const f = fuzzyScore(q, it.name);
      if (f !== null) s = f;
      else if (it.kind === "command") {
        const h = fuzzyScore(q, it.hint);
        if (h !== null) s = h - 100;
      }
    }
    if (s !== null) scored.push({ it, s, i });
  });
  const groupRank = (it: SlashItem) => (it.group === "Commands" ? 0 : 1);
  scored.sort((a, b) => groupRank(a.it) - groupRank(b.it) || b.s - a.s || a.i - b.i);
  return scored.slice(0, limit).map((x) => x.it);
}

/** "/name args" → name (lower-case) when `text` is a single-line slash invocation. */
export function slashNameOf(text: string): string | null {
  const m = /^\s*\/([\p{L}\p{N}][\p{L}\p{N}_.-]*)(?:\s|$)/u.exec(text);
  return m ? m[1].toLowerCase() : null;
}
