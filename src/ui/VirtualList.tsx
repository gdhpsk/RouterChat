/**
 * Windowed list (performance.md §5.2 option A): dynamic heights measured by one shared ResizeObserver,
 * prefix sums + binary search for the range, anchoring when rows above the viewport change height or
 * items are prepended, stick-to-bottom within 80 px, scrollToIndex with correction after measurement,
 * onNearStart for paging. `rowHeight` switches to the fixed-row fast path (no measuring).
 */
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { observeResize, useResizeObserver } from "./hooks";
import { buildOffsets, computeRange, findIndex, fixedRange, isNearBottom, scrollTargetFor } from "./virtualMath";

export interface VirtualListProps<T> {
  items: T[];
  getKey: (item: T, index: number) => string;
  render: (item: T, index: number) => ReactNode;
  /** fixed row height in px; omit for dynamic measurement */
  rowHeight?: number;
  estimate?: (item: T, index: number) => number;
  /** viewports, default 1.5 above / 2.5 below */
  overscan?: number;
  /** keep the bottom pinned when the user is within 80px of it */
  stickToBottom?: boolean;
  onNearStart?: () => void;
  className?: string;
  ariaLabel?: string;
  role?: string;
}

export interface VirtualListHandle {
  scrollToIndex(i: number, align?: "start" | "center" | "end"): void;
  scrollToBottom(): void;
  isAtBottom(): boolean;
}

const DEFAULT_ESTIMATE = 48;
const NEAR_START_ROWS = 20;
const BOTTOM_THRESHOLD = 80;

interface Pending {
  index: number;
  align: "start" | "center" | "end";
  tries: number;
}

function Row({ k, fixedHeight, report, children }: { k: string; fixedHeight?: number; report: (k: string, h: number) => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (fixedHeight !== undefined) return;
    const el = ref.current;
    if (!el) return;
    report(k, el.getBoundingClientRect().height);
    if (typeof ResizeObserver === "undefined") return;
    return observeResize(el, (_r, entry) => {
      if (!el.isConnected) return;
      const box = entry.borderBoxSize?.[0];
      report(k, box ? box.blockSize : el.getBoundingClientRect().height);
    });
  }, [k, fixedHeight, report]);
  return (
    <div ref={ref} className="ui-vlist-row" data-vkey={k} style={fixedHeight !== undefined ? { height: fixedHeight } : undefined}>
      {children}
    </div>
  );
}

export function VirtualList<T>(p: VirtualListProps<T> & { handleRef?: Ref<VirtualListHandle> }): JSX.Element {
  const { items, render, rowHeight, overscan, stickToBottom = false, onNearStart, className, ariaLabel, role, handleRef } = p;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const heights = useRef(new Map<string, number>());
  const [hv, setHv] = useState(0);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  const atBottom = useRef(stickToBottom);
  const anchor = useRef<{ key: string; delta: number } | null>(null);
  const pending = useRef<Pending | null>(null);
  const nearStartFired = useRef(false);
  const getKeyRef = useRef(p.getKey);
  getKeyRef.current = p.getKey;
  const estimateRef = useRef(p.estimate);
  estimateRef.current = p.estimate;
  const onNearStartRef = useRef(onNearStart);
  onNearStartRef.current = onNearStart;

  const layout = useMemo(() => {
    const n = items.length;
    const keys = new Array<string>(n);
    const hs = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const k = getKeyRef.current(items[i], i);
      keys[i] = k;
      if (rowHeight !== undefined) hs[i] = rowHeight;
      else hs[i] = heights.current.get(k) ?? estimateRef.current?.(items[i], i) ?? DEFAULT_ESTIMATE;
    }
    const indexByKey = new Map<string, number>();
    keys.forEach((k, i) => indexByKey.set(k, i));
    // drop measurements of rows that are gone (bounded memory for long sessions)
    if (heights.current.size > n * 2 + 200) {
      for (const k of heights.current.keys()) if (!indexByKey.has(k)) heights.current.delete(k);
    }
    return { keys, offsets: buildOffsets(hs), indexByKey };
    // hv: re-run when a measured height changed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, hv, rowHeight]);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const report = useCallback((k: string, h: number) => {
    const old = heights.current.get(k);
    if (old !== undefined && Math.abs(old - h) < 0.5) return;
    heights.current.set(k, h);
    setHv((v) => v + 1);
  }, []);

  useResizeObserver(scrollerRef, (r) => setViewport(Math.round(r.height)));

  const captureAnchor = (st: number) => {
    const { keys, offsets } = layoutRef.current;
    if (!keys.length) {
      anchor.current = null;
      return;
    }
    const i = findIndex(offsets, st);
    anchor.current = { key: keys[i], delta: offsets[i] - st };
  };

  const checkNearStart = (st: number) => {
    const { offsets, keys } = layoutRef.current;
    if (!keys.length || !onNearStartRef.current) return;
    const first = findIndex(offsets, st);
    if (first < NEAR_START_ROWS) {
      if (!nearStartFired.current) {
        nearStartFired.current = true;
        onNearStartRef.current();
      }
    } else {
      nearStartFired.current = false;
    }
  };

  // re-arm onNearStart when items change (e.g. an older page was prepended)
  useEffect(() => {
    nearStartFired.current = false;
    const el = scrollerRef.current;
    if (el) checkNearStart(el.scrollTop);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items.length]);

  // anchoring / stick-to-bottom / pending scrollToIndex after every layout change
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const { offsets, keys, indexByKey } = layout;
    const vh = el.clientHeight;
    const pend = pending.current;
    if (pend && keys.length) {
      const target = scrollTargetFor(offsets, pend.index, vh, pend.align);
      if (Math.abs(el.scrollTop - target) >= 1) el.scrollTop = target;
      pend.tries++;
      const measured = rowHeight !== undefined || heights.current.has(keys[Math.min(pend.index, keys.length - 1)]);
      if ((measured && pend.tries >= 2) || pend.tries > 6) pending.current = null;
    } else if (stickToBottom && atBottom.current) {
      const max = Math.max(0, offsets[offsets.length - 1] - vh);
      if (Math.abs(el.scrollTop - max) >= 1) el.scrollTop = max;
    } else if (anchor.current) {
      const i = indexByKey.get(anchor.current.key);
      if (i !== undefined) {
        const target = Math.max(0, offsets[i] - anchor.current.delta);
        if (Math.abs(el.scrollTop - target) >= 1) el.scrollTop = target;
      }
    }
    const st = el.scrollTop;
    captureAnchor(st);
    if (st !== scrollTop) setScrollTop(st);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, viewport]);

  const cancelPending = () => {
    pending.current = null;
  };

  const onScroll = () => {
    const el = scrollerRef.current;
    if (!el) return;
    const st = el.scrollTop;
    atBottom.current = isNearBottom(st, el.clientHeight, el.scrollHeight, BOTTOM_THRESHOLD);
    captureAnchor(st);
    setScrollTop(st);
    checkNearStart(st);
  };

  useImperativeHandle(
    handleRef,
    () => ({
      scrollToIndex(i, align = "start") {
        const el = scrollerRef.current;
        const { offsets, keys } = layoutRef.current;
        if (!el || !keys.length) return;
        const index = Math.min(Math.max(0, i), keys.length - 1);
        pending.current = { index, align, tries: 0 };
        atBottom.current = false;
        el.scrollTop = scrollTargetFor(offsets, index, el.clientHeight, align);
        captureAnchor(el.scrollTop);
        setScrollTop(el.scrollTop);
      },
      scrollToBottom() {
        const el = scrollerRef.current;
        if (!el) return;
        pending.current = null;
        atBottom.current = true;
        el.scrollTop = el.scrollHeight;
        setScrollTop(el.scrollTop);
      },
      isAtBottom() {
        return atBottom.current;
      },
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const { keys, offsets } = layout;
  const n = keys.length;
  const vp = viewport || (typeof window !== "undefined" ? window.innerHeight : 800);
  const [above, below] = overscan !== undefined ? [overscan, overscan] : [1.5, 2.5];
  const range = rowHeight !== undefined ? fixedRange(n, rowHeight, scrollTop, vp, above, below) : computeRange(offsets, scrollTop, vp, above, below);
  const total = n ? offsets[n] : 0;
  const top = n ? offsets[range.start] : 0;

  const rows: ReactNode[] = [];
  for (let i = range.start; i < range.end && i < n; i++) {
    rows.push(
      <Row key={keys[i]} k={keys[i]} fixedHeight={rowHeight} report={report}>
        {render(items[i], i)}
      </Row>,
    );
  }

  return (
    <div
      ref={scrollerRef}
      className={`ui-vlist${className ? ` ${className}` : ""}`}
      role={role}
      aria-label={ariaLabel}
      onScroll={onScroll}
      onWheel={cancelPending}
      onPointerDown={cancelPending}
      onKeyDown={cancelPending}
    >
      <div className="ui-vlist-inner" style={{ height: total }}>
        <div className="ui-vlist-window" style={{ transform: `translateY(${top}px)` }}>
          {rows}
        </div>
      </div>
    </div>
  );
}
