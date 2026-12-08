// Settings search (§2.13): ranks registered section entries plus external entries (Library results from P14).
// Pure: no React, no stores. Used by SettingsPage and unit-tested.
import type { SettingsSection } from "../core/types";
import { fuzzyScore } from "../ui/fuzzy";

export interface SearchableEntry {
  label: string;
  description?: string;
  keywords?: string[];
}

export interface SearchableSection {
  id: SettingsSection;
  title: string;
  entries: (SearchableEntry & { anchor: string })[];
}

export interface SearchableExternal extends SearchableEntry {
  group: string;
  open: () => void;
}

export interface SettingsSearchHit {
  label: string;
  description?: string;
  score: number;
  /** internal hits */
  sectionId?: SettingsSection;
  anchor?: string;
  /** external hits */
  open?: () => void;
}

export interface SettingsSearchGroup {
  /** "section:<id>" or "external:<group>" */
  key: string;
  title: string;
  sectionId?: SettingsSection;
  external: boolean;
  hits: SettingsSearchHit[];
}

const norm = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "");

/** all whitespace-separated words of `q` occur in `text` */
function allWords(q: string, text: string): boolean {
  const t = norm(text);
  const words = norm(q).split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => t.includes(w));
}

/**
 * Score of one entry for a query (null = no match). Label matches dominate; keywords count almost as much;
 * descriptions only count on whole-word substring hits (fuzzy subsequences over long text match nearly anything).
 */
export function scoreEntry(query: string, e: SearchableEntry, sectionTitle?: string): number | null {
  const q = query.trim();
  if (!q) return null;
  const nq = norm(q);
  let best: number | null = null;
  const take = (v: number | null) => {
    if (v !== null && (best === null || v > best)) best = v;
  };

  const label = norm(e.label);
  // label: exact > prefix > substring > fuzzy
  if (label === nq) take(1000);
  else if (label.startsWith(nq)) take(800 - label.length);
  else if (allWords(q, e.label)) take(600 - label.indexOf(nq.split(/\s+/)[0]) - label.length * 0.5);
  else {
    const f = fuzzyScore(q, e.label);
    if (f !== null && f > nq.length * 2) take(200 + f);
  }

  for (const k of e.keywords ?? []) {
    const kn = norm(k);
    if (kn === nq) take(700);
    else if (kn.startsWith(nq)) take(550 - kn.length);
    else if (allWords(q, k)) take(450);
  }

  if (e.description && allWords(q, e.description)) take(300);
  if (sectionTitle && allWords(q, sectionTitle)) take(150);
  return best;
}

/**
 * Grouped results: one group per settings section (titled with the section title) and one per external group
 * ("Library"). Groups are ordered by their best hit, hits by score; at most `limitPerGroup` hits per group.
 */
export function searchSettings(
  query: string,
  sections: readonly SearchableSection[],
  external: readonly SearchableExternal[] = [],
  limitPerGroup = 8,
): SettingsSearchGroup[] {
  if (!query.trim()) return [];
  const groups = new Map<string, SettingsSearchGroup>();
  for (const s of sections) {
    for (const e of s.entries) {
      const score = scoreEntry(query, e, s.title);
      if (score === null) continue;
      const key = `section:${s.id}`;
      let g = groups.get(key);
      if (!g) {
        g = { key, title: s.title, sectionId: s.id, external: false, hits: [] };
        groups.set(key, g);
      }
      g.hits.push({ label: e.label, description: e.description, score, sectionId: s.id, anchor: e.anchor });
    }
  }
  for (const e of external) {
    const score = scoreEntry(query, e, e.group);
    if (score === null) continue;
    const key = `external:${e.group}`;
    let g = groups.get(key);
    if (!g) {
      g = { key, title: e.group, external: true, hits: [] };
      groups.set(key, g);
    }
    g.hits.push({ label: e.label, description: e.description, score, open: e.open });
  }
  const out = [...groups.values()];
  for (const g of out) {
    g.hits.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
    g.hits = g.hits.slice(0, limitPerGroup);
  }
  out.sort((a, b) => b.hits[0].score - a.hits[0].score || a.title.localeCompare(b.title));
  return out;
}

/** flat list in display order (keyboard navigation over results) */
export function flattenHits(groups: readonly SettingsSearchGroup[]): SettingsSearchHit[] {
  return groups.flatMap((g) => g.hits);
}
