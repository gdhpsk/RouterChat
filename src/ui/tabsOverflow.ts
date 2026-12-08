/** Pure helper for Tabs overflow: which tabs stay visible and which go into the "⋯ more" menu. */

export interface TabsPartition {
  visible: number[];
  overflow: number[];
}

/**
 * Keep tabs in order while they fit into `available` px (with `gap` between them).
 * When not all fit, room for the "more" button (`moreWidth`) is reserved and the
 * selected tab is always kept visible (it replaces the last visible tab if needed).
 */
export function partitionTabs(widths: readonly number[], available: number, selected: number, moreWidth: number, gap = 0): TabsPartition {
  const n = widths.length;
  const all = Array.from({ length: n }, (_, i) => i);
  if (n === 0) return { visible: [], overflow: [] };
  const total = widths.reduce((s, w) => s + w, 0) + gap * Math.max(0, n - 1);
  if (total <= available) return { visible: all, overflow: [] };

  const budget = available - moreWidth - gap;
  const visible: number[] = [];
  let used = 0;
  for (let i = 0; i < n; i++) {
    const w = widths[i] + (visible.length ? gap : 0);
    if (used + w > budget) break;
    visible.push(i);
    used += w;
  }
  if (selected >= 0 && selected < n && !visible.includes(selected)) {
    const selW = widths[selected] + (visible.length ? gap : 0);
    // drop trailing tabs until the selected one fits
    while (visible.length && used + selW > budget) {
      const dropped = visible.pop()!;
      used -= widths[dropped] + (visible.length ? gap : 0);
    }
    visible.push(selected);
    visible.sort((a, b) => a - b);
  }
  const vis = new Set(visible);
  return { visible, overflow: all.filter((i) => !vis.has(i)) };
}
