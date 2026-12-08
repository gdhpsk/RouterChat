/** Pure range math for VirtualList (performance.md §5.2 option A). No DOM. */

export interface Range {
  /** first rendered index (inclusive) */
  start: number;
  /** last rendered index (exclusive) */
  end: number;
}

/** Prefix sums: offsets[i] = top of row i; offsets[n] = total height. */
export function buildOffsets(heights: ArrayLike<number>): Float64Array {
  const n = heights.length;
  const out = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) out[i + 1] = out[i] + Math.max(0, heights[i] || 0);
  return out;
}

/** Index of the row containing y (largest i with offsets[i] <= y), clamped to [0, n-1]; -1 when empty. */
export function findIndex(offsets: ArrayLike<number>, y: number): number {
  const n = offsets.length - 1;
  if (n <= 0) return -1;
  if (y <= 0) return 0;
  if (y >= offsets[n]) return n - 1;
  let lo = 0;
  let hi = n - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (offsets[mid] <= y) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Visible range plus overscan (in viewports above/below) for dynamic heights. */
export function computeRange(
  offsets: ArrayLike<number>,
  scrollTop: number,
  viewport: number,
  overscanAbove = 1.5,
  overscanBelow = 2.5,
): Range {
  const n = offsets.length - 1;
  if (n <= 0) return { start: 0, end: 0 };
  const vp = Math.max(0, viewport);
  const top = scrollTop - overscanAbove * vp;
  const bottom = scrollTop + vp + overscanBelow * vp;
  const start = findIndex(offsets, top);
  let end = findIndex(offsets, bottom) + 1;
  if (end > n) end = n;
  return { start: Math.max(0, start), end: Math.max(start + 1, end) };
}

/** Fast path for fixed-height rows. */
export function fixedRange(
  count: number,
  rowHeight: number,
  scrollTop: number,
  viewport: number,
  overscanAbove = 1.5,
  overscanBelow = 2.5,
): Range {
  if (count <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  const vp = Math.max(0, viewport);
  const start = Math.max(0, Math.floor((scrollTop - overscanAbove * vp) / rowHeight));
  const end = Math.min(count, Math.ceil((scrollTop + vp + overscanBelow * vp) / rowHeight));
  return { start: Math.min(start, count - 1), end: Math.max(Math.min(start, count - 1) + 1, end) };
}

/** First row whose box intersects the viewport (no overscan). */
export function firstVisible(offsets: ArrayLike<number>, scrollTop: number): number {
  return findIndex(offsets, scrollTop);
}

export function isNearBottom(scrollTop: number, clientHeight: number, scrollHeight: number, threshold = 80): boolean {
  return scrollHeight - scrollTop - clientHeight <= threshold;
}

/** scrollTop that shows row i with the given alignment, clamped to the scrollable range. */
export function scrollTargetFor(
  offsets: ArrayLike<number>,
  index: number,
  viewport: number,
  align: "start" | "center" | "end" = "start",
): number {
  const n = offsets.length - 1;
  if (n <= 0) return 0;
  const i = Math.min(Math.max(0, index), n - 1);
  const top = offsets[i];
  const h = offsets[i + 1] - top;
  let target = top;
  if (align === "center") target = top - (viewport - h) / 2;
  else if (align === "end") target = top + h - viewport;
  const max = Math.max(0, offsets[n] - viewport);
  return Math.min(Math.max(0, target), max);
}

/**
 * Anchoring: given the anchor row's offset before and after a layout change,
 * the scrollTop that keeps that row at the same viewport position.
 */
export function anchoredScrollTop(prevScrollTop: number, prevAnchorOffset: number, nextAnchorOffset: number): number {
  return Math.max(0, prevScrollTop + (nextAnchorOffset - prevAnchorOffset));
}

/** Default height estimate for chat-like content (performance.md §5.2). */
export function estimateTextHeight(chars: number, extras = 0): number {
  return Math.round(80 + (chars / 90) * 22 + extras);
}
