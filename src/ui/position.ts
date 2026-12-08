/** Pure positioning for popovers, menus and tooltips: placement, flip and viewport clamping. No DOM. */

export type Placement = "bottom-start" | "bottom-end" | "top-start" | "top-end" | "right-start" | "left-start" | "bottom" | "top";
export type Side = "top" | "bottom" | "left" | "right";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Size {
  width: number;
  height: number;
}

export interface Positioned {
  top: number;
  left: number;
  placement: Placement;
  /** space available along the main axis (for max-height) */
  maxHeight: number;
}

function sideOf(p: Placement): Side {
  if (p.startsWith("bottom")) return "bottom";
  if (p.startsWith("top")) return "top";
  if (p.startsWith("right")) return "right";
  return "left";
}

function flipPlacement(p: Placement): Placement {
  switch (p) {
    case "bottom-start":
      return "top-start";
    case "bottom-end":
      return "top-end";
    case "top-start":
      return "bottom-start";
    case "top-end":
      return "bottom-end";
    case "bottom":
      return "top";
    case "top":
      return "bottom";
    case "right-start":
      return "left-start";
    case "left-start":
      return "right-start";
  }
}

function place(a: Rect, f: Size, p: Placement, gap: number): { top: number; left: number } {
  switch (p) {
    case "bottom-start":
      return { top: a.y + a.height + gap, left: a.x };
    case "bottom-end":
      return { top: a.y + a.height + gap, left: a.x + a.width - f.width };
    case "bottom":
      return { top: a.y + a.height + gap, left: a.x + (a.width - f.width) / 2 };
    case "top-start":
      return { top: a.y - gap - f.height, left: a.x };
    case "top-end":
      return { top: a.y - gap - f.height, left: a.x + a.width - f.width };
    case "top":
      return { top: a.y - gap - f.height, left: a.x + (a.width - f.width) / 2 };
    case "right-start":
      return { top: a.y, left: a.x + a.width + gap };
    case "left-start":
      return { top: a.y, left: a.x - gap - f.width };
  }
}

function spaceOn(side: Side, a: Rect, vp: Size, gap: number, margin: number): number {
  switch (side) {
    case "bottom":
      return vp.height - (a.y + a.height + gap) - margin;
    case "top":
      return a.y - gap - margin;
    case "right":
      return vp.width - (a.x + a.width + gap) - margin;
    case "left":
      return a.x - gap - margin;
  }
}

/**
 * Compute a fixed-position box for a floating element.
 * Flips to the opposite side when it doesn't fit and the other side has more room,
 * then clamps into the viewport (minus `margin`).
 */
export function computePosition(
  anchor: Rect,
  floating: Size,
  viewport: Size,
  placement: Placement = "bottom-start",
  gap = 4,
  margin = 8,
): Positioned {
  let p = placement;
  const side = sideOf(p);
  const need = side === "top" || side === "bottom" ? floating.height : floating.width;
  const here = spaceOn(side, anchor, viewport, gap, margin);
  if (need > here) {
    const alt = flipPlacement(p);
    const there = spaceOn(sideOf(alt), anchor, viewport, gap, margin);
    if (there > here) p = alt;
  }
  let { top, left } = place(anchor, floating, p, gap);
  const finalSide = sideOf(p);
  const maxHeight =
    finalSide === "top" || finalSide === "bottom"
      ? Math.max(0, spaceOn(finalSide, anchor, viewport, gap, margin))
      : Math.max(0, viewport.height - 2 * margin);
  const h = Math.min(floating.height, maxHeight || floating.height);
  // clamp
  left = Math.min(left, viewport.width - margin - floating.width);
  left = Math.max(margin, left);
  top = Math.min(top, viewport.height - margin - h);
  top = Math.max(margin, top);
  return { top: Math.round(top), left: Math.round(left), placement: p, maxHeight: Math.floor(maxHeight) };
}

export function sideToPlacement(side: Side): Placement {
  switch (side) {
    case "top":
      return "top";
    case "bottom":
      return "bottom";
    case "right":
      return "right-start";
    case "left":
      return "left-start";
  }
}

/** Center-aligned placement for tooltips on the left/right side. */
export function computeTooltipPosition(anchor: Rect, floating: Size, viewport: Size, side: Side, gap = 6, margin = 6): Positioned & { side: Side } {
  if (side === "left" || side === "right") {
    const centered: Rect = { x: anchor.x, y: anchor.y + anchor.height / 2 - floating.height / 2, width: anchor.width, height: floating.height };
    const r = computePosition(centered, floating, viewport, side === "right" ? "right-start" : "left-start", gap, margin);
    return { ...r, side: sideOf(r.placement) };
  }
  const r = computePosition(anchor, floating, viewport, side, gap, margin);
  return { ...r, side: sideOf(r.placement) };
}
