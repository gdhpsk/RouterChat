// Message tree helpers (P01, pure). Messages carry parentId; Conversation.currentLeafId selects the visible path.
import type { ChatMessage } from "./types";

type ById = Record<string, ChatMessage>;

/** Root → leaf path by walking parents from `leafId`. Missing links stop the walk; cycles are guarded. */
export function pathTo(byId: ById, leafId: string | null): ChatMessage[] {
  const out: ChatMessage[] = [];
  const seen = new Set<string>();
  let id = leafId;
  while (id && !seen.has(id)) {
    const m = byId[id];
    if (!m) break;
    seen.add(id);
    out.push(m);
    id = m.parentId;
  }
  return out.reverse();
}

/** Children of `parentId` (null = roots), sorted by seq. */
export function childrenOf(byId: ById, parentId: string | null): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (const k in byId) {
    const m = byId[k];
    if ((m.parentId ?? null) === parentId) out.push(m);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** parentId (null → "") → children sorted by seq, for repeated lookups. */
export function childIndex(byId: ById): Map<string, ChatMessage[]> {
  const map = new Map<string, ChatMessage[]>();
  for (const k in byId) {
    const m = byId[k];
    const key = m.parentId ?? "";
    let list = map.get(key);
    if (!list) map.set(key, (list = []));
    list.push(m);
  }
  for (const list of map.values()) list.sort((a, b) => a.seq - b.seq);
  return map;
}

/** Deepest descendant of `fromId`, following the highest-seq child at each step. */
export function deepestLeaf(byId: ById, fromId: string): string {
  const idx = childIndex(byId);
  let id = fromId;
  const seen = new Set<string>([id]);
  for (;;) {
    const kids = idx.get(id);
    if (!kids || !kids.length) return id;
    const next = kids[kids.length - 1].id;
    if (seen.has(next)) return id;
    seen.add(next);
    id = next;
  }
}

/** Remove `msgId`, re-parenting its children to its parent. Returns a new map (changed children are new objects). */
export function reparentOnDelete(byId: ById, msgId: string): ById {
  const m = byId[msgId];
  if (!m) return byId;
  const out: ById = {};
  for (const k in byId) {
    if (k === msgId) continue;
    const c = byId[k];
    out[k] = c.parentId === msgId ? { ...c, parentId: m.parentId } : c;
  }
  return out;
}

/** Position of `msgId` among its siblings (same parent), by seq. */
export function siblingInfo(byId: ById, msgId: string): { index: number; count: number; ids: string[] } {
  const m = byId[msgId];
  if (!m) return { index: 0, count: 0, ids: [] };
  const ids = childrenOf(byId, m.parentId ?? null).map((x) => x.id);
  return { index: Math.max(0, ids.indexOf(msgId)), count: ids.length, ids };
}

/** True when `ancestorId` is on the path from the root to `id` (inclusive). */
export function isOnPath(byId: ById, leafId: string | null, id: string): boolean {
  const seen = new Set<string>();
  let cur = leafId;
  while (cur && !seen.has(cur)) {
    if (cur === id) return true;
    seen.add(cur);
    cur = byId[cur]?.parentId ?? null;
  }
  return false;
}

/** All descendants of `id` (excluding it). */
export function descendantsOf(byId: ById, id: string): string[] {
  const idx = childIndex(byId);
  const out: string[] = [];
  const stack = [id];
  const seen = new Set<string>([id]);
  while (stack.length) {
    const cur = stack.pop() as string;
    for (const c of idx.get(cur) ?? []) {
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c.id);
      stack.push(c.id);
    }
  }
  return out;
}
