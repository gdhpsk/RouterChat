// Find-in-chat match highlighting in rendered blocks via the CSS Custom Highlight API (Chromium/WebView2).
// Ranges over existing text nodes: no DOM mutation, so React-owned Markdown output is never touched.
import { findAll } from "../model/findInPath";
import type { FindHit } from "../model/findInPath";

const ALL = "rc-find";
const CURRENT = "rc-find-current";

function supported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

export function clearFindHighlights(): void {
  if (!supported()) return;
  CSS.highlights.delete(ALL);
  CSS.highlights.delete(CURRENT);
}

function rangesIn(el: Element, query: string): Range[] {
  const out: Range[] = [];
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const text = n.nodeValue ?? "";
    for (const i of findAll(text, query)) {
      const r = document.createRange();
      r.setStart(n, i);
      r.setEnd(n, i + query.length);
      out.push(r);
    }
  }
  return out;
}

/** Element that holds the text of a hit (content / reasoning / tool title), if it is mounted. */
export function hitElement(root: HTMLElement, hit: FindHit, toolCallId?: string): Element | null {
  const esc = (s: string) => (typeof CSS !== "undefined" && CSS.escape ? CSS.escape(s) : s.replace(/"/g, '\\"'));
  if (hit.field === "tool" && toolCallId) return root.querySelector(`[data-call-id="${esc(toolCallId)}"] [data-find-field="tool"]`);
  const msg = root.querySelector(`[data-msg-id="${esc(hit.msgId)}"]`);
  if (!msg) return null;
  if (hit.field === "reasoning") return msg.querySelector(".ch-reasoning-body");
  return msg.querySelector('[data-find-field="content"]');
}

/**
 * Highlights every occurrence of `query` in the mounted searchable elements under `root`, and the
 * `ordinal`-th occurrence inside `current` as the current match. Returns the current range (for scrolling).
 */
export function applyFindHighlights(root: HTMLElement, query: string, current: { el: Element; ordinal: number } | null): Range | null {
  if (!supported() || !query.trim()) {
    clearFindHighlights();
    return null;
  }
  const all: Range[] = [];
  root.querySelectorAll('[data-find-field], .ch-reasoning-body').forEach((el) => {
    all.push(...rangesIn(el, query));
  });
  let cur: Range | null = null;
  if (current) {
    const own = rangesIn(current.el, query);
    cur = own[Math.min(Math.max(0, current.ordinal), own.length - 1)] ?? null;
  }
  CSS.highlights.set(ALL, new Highlight(...all));
  if (cur) CSS.highlights.set(CURRENT, new Highlight(cur));
  else CSS.highlights.delete(CURRENT);
  return cur;
}

/** Scrolls `scroller` so `range` is visible (after the row itself was scrolled into view). */
export function revealRange(scroller: HTMLElement, range: Range): void {
  const r = range.getBoundingClientRect();
  const s = scroller.getBoundingClientRect();
  if (r.height === 0 && r.width === 0) return;
  const margin = 80;
  if (r.top < s.top + margin) scroller.scrollTop -= s.top + margin - r.top;
  else if (r.bottom > s.bottom - margin) scroller.scrollTop += r.bottom - (s.bottom - margin);
}
