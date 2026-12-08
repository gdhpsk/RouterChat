/**
 * WCAG contrast helpers and a tiny tokens.css resolver (P02).
 * Used by the contrast unit test and by the dev Gallery; not part of the runtime barrel.
 */

export interface Rgba {
  r: number;
  g: number;
  b: number;
  a: number;
}

export function parseColor(input: string): Rgba | null {
  const s = input.trim().toLowerCase();
  if (s === "white") return { r: 255, g: 255, b: 255, a: 1 };
  if (s === "black") return { r: 0, g: 0, b: 0, a: 1 };
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    const h = m[1];
    if (h.length === 3 || h.length === 4) {
      const [r, g, b, a] = h.split("").map((c) => parseInt(c + c, 16));
      return { r, g, b, a: h.length === 4 ? a / 255 : 1 };
    }
    if (h.length === 6 || h.length === 8) {
      const r = parseInt(h.slice(0, 2), 16);
      const g = parseInt(h.slice(2, 4), 16);
      const b = parseInt(h.slice(4, 6), 16);
      const a = h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1;
      return { r, g, b, a };
    }
    return null;
  }
  m = /^rgba?\(([^)]+)\)$/.exec(s);
  if (m) {
    const parts = m[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length < 3 || parts.some((p) => Number.isNaN(p))) return null;
    return { r: parts[0], g: parts[1], b: parts[2], a: parts[3] ?? 1 };
  }
  return null;
}

/** alpha-composite `fg` over an opaque `bg` */
export function blend(fg: Rgba, bg: Rgba): Rgba {
  const a = fg.a;
  return { r: fg.r * a + bg.r * (1 - a), g: fg.g * a + bg.g * (1 - a), b: fg.b * a + bg.b * (1 - a), a: 1 };
}

export function relativeLuminance(c: Rgba): number {
  const ch = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * ch(c.r) + 0.7152 * ch(c.g) + 0.0722 * ch(c.b);
}

export function contrastRatio(fg: string | Rgba, bg: string | Rgba): number {
  const b = typeof bg === "string" ? parseColor(bg) : bg;
  let f = typeof fg === "string" ? parseColor(fg) : fg;
  if (!f || !b) throw new Error(`unparseable colour: ${String(fg)} / ${String(bg)}`);
  if (f.a < 1) f = blend(f, b);
  const l1 = relativeLuminance(f);
  const l2 = relativeLuminance(b);
  const [hi, lo] = l1 > l2 ? [l1, l2] : [l2, l1];
  return (hi + 0.05) / (lo + 0.05);
}

interface Decl {
  value: string;
  specificity: number;
  order: number;
}

/**
 * Resolve custom properties of tokens.css for a theme/accent combination.
 * Understands only `:root`, `:root[data-theme="…"]`, `:root[data-accent="…"]` selectors
 * (what tokens.css uses for colours) and `var(--x)` references.
 */
function stripAtRules(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    if (css[i] === "@") {
      const open = css.indexOf("{", i);
      const semi = css.indexOf(";", i);
      if (semi >= 0 && (open < 0 || semi < open)) {
        i = semi + 1;
        continue;
      }
      if (open >= 0) {
        let depth = 1;
        let j = open + 1;
        while (j < css.length && depth > 0) {
          if (css[j] === "{") depth++;
          else if (css[j] === "}") depth--;
          j++;
        }
        i = j;
        continue;
      }
    }
    out += css[i++];
  }
  return out;
}

export function resolveTokens(css: string, theme: "light" | "dark", accent: string): Record<string, string> {
  const clean = stripAtRules(css.replace(/\/\*[\s\S]*?\*\//g, ""));
  const rule = /([^{}]+)\{([^{}]*)\}/g;
  const decls = new Map<string, Decl>();
  let order = 0;
  let m: RegExpExecArray | null;
  while ((m = rule.exec(clean))) {
    const selectors = m[1].split(",").map((s) => s.trim());
    let spec = -1;
    for (const sel of selectors) {
      const sm = /^:root((?:\[data-[a-z]+="[^"]*"\])*)$/.exec(sel);
      if (!sm) continue;
      const attrs = [...sm[1].matchAll(/\[data-([a-z]+)="([^"]*)"\]/g)];
      const ok = attrs.every(([, k, v]) => (k === "theme" ? v === theme : k === "accent" ? v === accent : false));
      if (!ok) continue;
      spec = Math.max(spec, 1 + attrs.length);
    }
    if (spec < 0) continue;
    for (const d of m[2].split(";")) {
      const i = d.indexOf(":");
      if (i < 0) continue;
      const name = d.slice(0, i).trim();
      if (!name.startsWith("--")) continue;
      const value = d.slice(i + 1).trim();
      order++;
      const prev = decls.get(name);
      if (!prev || spec > prev.specificity || (spec === prev.specificity && order > prev.order)) {
        decls.set(name, { value, specificity: spec, order });
      }
    }
  }
  const raw: Record<string, string> = {};
  for (const [k, v] of decls) raw[k] = v.value;
  const out: Record<string, string> = {};
  const resolve = (name: string, depth: number): string => {
    if (depth > 20) return "";
    const v = raw[name];
    if (v === undefined) return "";
    return v.replace(/var\((--[\w-]+)(?:\s*,\s*([^)]+))?\)/g, (_, ref: string, fb?: string) => {
      const r = resolve(ref, depth + 1);
      return r || (fb ?? "").trim();
    });
  };
  for (const k of Object.keys(raw)) out[k] = resolve(k, 0);
  return out;
}
