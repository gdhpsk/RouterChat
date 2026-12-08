// Sidebar stable ordering, row flattening and keyboard/selection helpers (§2.3). Pure.

export interface GroupLike {
  id: string;
  convIds: string[];
}

/** frozen display order: group ids, and conversation ids per group */
export interface SidebarOrder {
  groups: string[];
  rows: Record<string, string[]>;
}

export function orderFromGroups(live: readonly GroupLike[]): SidebarOrder {
  const rows: Record<string, string[]> = {};
  for (const g of live) rows[g.id] = [...g.convIds];
  return { groups: live.map((g) => g.id), rows };
}

/**
 * Keeps the previous order while the sidebar must stay stable (§2.3: rows never move under the cursor while the sidebar
 * is hovered or focused). With `recompute` (app start, view switch, creating/opening a conversation, window focus) the
 * live order is adopted. Otherwise:
 * - membership is live (deleted/archived/moved conversations leave their group, new ones appear),
 * - existing groups and rows keep their previous relative order,
 * - groups that did not exist before are inserted at their live position; new rows of a group go to its top
 *   (live order puts the newest first).
 */
export function stabilizeOrder(prev: SidebarOrder | null, live: readonly GroupLike[], recompute: boolean): SidebarOrder {
  if (!prev || recompute) return orderFromGroups(live);
  const liveIds = live.map((g) => g.id);
  const liveSet = new Set(liveIds);
  const kept = prev.groups.filter((id) => liveSet.has(id));
  const keptSet = new Set(kept);
  // insert new groups at their live index (relative to kept groups that precede them in live order)
  const groups: string[] = [...kept];
  for (let i = 0; i < liveIds.length; i++) {
    const id = liveIds[i];
    if (keptSet.has(id)) continue;
    // position after the nearest preceding live group that is already placed
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = groups.indexOf(liveIds[j]);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    groups.splice(at, 0, id);
  }
  const rows: Record<string, string[]> = {};
  for (const g of live) {
    const members = new Set(g.convIds);
    const old = (prev.rows[g.id] ?? []).filter((id) => members.has(id));
    const oldSet = new Set(old);
    const fresh = g.convIds.filter((id) => !oldSet.has(id));
    rows[g.id] = [...fresh, ...old];
  }
  return { groups, rows };
}

export function sameOrder(a: SidebarOrder, b: SidebarOrder): boolean {
  if (a.groups.length !== b.groups.length || a.groups.some((g, i) => g !== b.groups[i])) return false;
  for (const g of a.groups) {
    const x = a.rows[g] ?? [];
    const y = b.rows[g] ?? [];
    if (x.length !== y.length || x.some((id, i) => id !== y[i])) return false;
  }
  return Object.keys(a.rows).length === Object.keys(b.rows).length;
}

/** live groups re-arranged into `order` (content stays live: titles, subtitles, flags) */
export function applyOrder<G extends GroupLike>(live: readonly G[], order: SidebarOrder): G[] {
  const byId = new Map(live.map((g) => [g.id, g]));
  const out: G[] = [];
  for (const id of order.groups) {
    const g = byId.get(id);
    if (!g) continue;
    const rows = order.rows[id];
    out.push(rows && sameMembers(rows, g.convIds) ? { ...g, convIds: rows } : g);
  }
  // anything the order does not know yet (defensive)
  for (const g of live) if (!order.groups.includes(g.id)) out.push(g);
  return out;
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(b);
  return a.every((x) => s.has(x));
}

/**
 * Should a pending recompute be applied now? Only when the sidebar is neither hovered nor focused, except for
 * explicit triggers (`force`: view switch, app start) which always apply.
 */
export function canRecompute(o: { pending: boolean; hovered: boolean; focused: boolean; force?: boolean }): boolean {
  if (!o.pending) return false;
  if (o.force) return true;
  return !o.hovered && !o.focused;
}

export type SidebarRow<G> = { type: "header"; group: G; key: string } | { type: "conv"; id: string; groupId: string; key: string };

/** headers count as rows (fixed-height virtualization); collapsed groups contribute only their header */
export function flattenRows<G extends GroupLike & { collapsible?: boolean }>(groups: readonly G[], collapsed: Readonly<Record<string, boolean>>, opts?: { headerless?: (g: G) => boolean }): SidebarRow<G>[] {
  const out: SidebarRow<G>[] = [];
  for (const g of groups) {
    const noHeader = opts?.headerless?.(g) ?? false;
    if (!noHeader) out.push({ type: "header", group: g, key: `h:${g.id}` });
    if (g.collapsible && collapsed[g.id]) continue;
    for (const id of g.convIds) out.push({ type: "conv", id, groupId: g.id, key: `c:${g.id}:${id}` });
  }
  return out;
}

/** visible conversation order (for Ctrl+Shift+[ / ] and Shift-click ranges); duplicates removed */
export function visibleConvOrder<G extends GroupLike & { collapsible?: boolean }>(groups: readonly G[], collapsed: Readonly<Record<string, boolean>>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const g of groups) {
    if (g.collapsible && collapsed[g.id]) continue;
    for (const id of g.convIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** previous/next conversation in the visible order; wraps; null when the list is empty */
export function adjacentConv(order: readonly string[], activeId: string | null, dir: 1 | -1): string | null {
  if (!order.length) return null;
  const i = activeId ? order.indexOf(activeId) : -1;
  if (i < 0) return dir === 1 ? order[0] : order[order.length - 1];
  return order[(i + dir + order.length) % order.length];
}

/** Shift-click range between the anchor and the target (inclusive), in visible order */
export function rangeSelect(order: readonly string[], anchor: string | null, target: string): string[] {
  const b = order.indexOf(target);
  const a = anchor ? order.indexOf(anchor) : -1;
  if (b < 0) return [target];
  if (a < 0) return [target];
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  return order.slice(lo, hi + 1);
}

/** Ctrl-click toggle */
export function toggleSelect(selection: readonly string[], id: string): string[] {
  return selection.includes(id) ? selection.filter((x) => x !== id) : [...selection, id];
}

/** lists over 150 rows are virtualized (§2.3) */
export const VIRTUALIZE_ABOVE = 150;
