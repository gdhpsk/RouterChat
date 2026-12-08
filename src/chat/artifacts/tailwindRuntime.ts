// Offline Tailwind utility CSS generator/runtime for sandboxed React artifacts.
// Dynamically imported only inside reactDocument() so it never enters the main entry bundle.

export function tailwindPreflightCss(theme: "dark" | "light"): string {
  const borderCol = theme === "dark" ? "#3f3f46" : "#e5e7eb";
  return (
    `*,::before,::after{box-sizing:border-box;border-width:0;border-style:solid;border-color:${borderCol};` +
    `--tw-translate-x:0;--tw-translate-y:0;--tw-rotate:0deg;--tw-skew-x:0deg;--tw-skew-y:0deg;--tw-scale-x:1;--tw-scale-y:1;` +
    `--tw-ring-inset: ;--tw-ring-offset-width:0px;--tw-ring-offset-color:#fff;--tw-ring-color:rgba(59,130,246,0.5);` +
    `--tw-shadow:0 0 #0000;--tw-gradient-from-position: ;--tw-gradient-via-position: ;--tw-gradient-to-position: }` +
    `h1,h2,h3,h4,h5,h6,p,blockquote,figure,pre,ul,ol,dl,dd{margin:0}` +
    `ul,ol{list-style:none;padding:0}` +
    `button,input,optgroup,select,textarea{font-family:inherit;font-size:100%;line-height:inherit;color:inherit;margin:0;padding:0}` +
    `button,[role=button]{cursor:pointer;background-color:transparent}` +
    `img,svg,video,canvas{display:block;vertical-align:middle}` +
    `table{border-collapse:collapse;border-color:inherit}` +
    `@keyframes tw-spin{to{transform:rotate(360deg)}}` +
    `@keyframes tw-ping{75%,100%{transform:scale(2);opacity:0}}` +
    `@keyframes tw-pulse{50%{opacity:.5}}` +
    `@keyframes tw-bounce{0%,100%{transform:translateY(-25%);animation-timing-function:cubic-bezier(.8,0,1,1)}50%{transform:none;animation-timing-function:cubic-bezier(0,0,.2,1)}}`
  );
}

export interface CompiledRule {
  css: string;
  /** Cascade bucket: 0=base, 1=state, 2=dark, 3=sm, 4=md, 5=lg, 6=xl, 7=2xl */
  layer: number;
}

/**
 * Self-contained factory with zero external references so `.toString()` can be inlined
 * verbatim into the offline artifact `<script>` as well as called directly in tests.
 */
function createTailwindEngine(): { compile: (rawClass: string) => CompiledRule | null } {
  const SHADES = ["50", "100", "200", "300", "400", "500", "600", "700", "800", "900", "950"];
  const RAW_PALETTE: Record<string, string> = {
    slate: "f8fafc f1f5f9 e2e8f0 cbd5e1 94a3b8 64748b 475569 334155 1e293b 0f172a 020617",
    gray: "f9fafb f3f4f6 e5e7eb d1d5db 9ca3af 6b7280 4b5563 374151 1f2937 111827 030712",
    zinc: "fafafa f4f4f5 e4e4e7 d4d4d8 a1a1aa 71717a 52525b 3f3f46 27272a 18181b 09090b",
    neutral: "fafafa f5f5f5 e5e5e5 d4d4d4 a3a3a3 737373 525252 404040 262626 171717 0a0a0a",
    stone: "fafaf9 f5f5f4 e7e5e4 d6d3d1 a8a29e 78716c 57534e 44403c 292524 1c1917 0c0a09",
    red: "fef2f2 fee2e2 fecaca fca5a5 f87171 ef4444 dc2626 b91c1c 991b1b 7f1d1d 450a0a",
    orange: "fff7ed ffedd5 fed7aa fdba74 fb923c f97316 ea580c c2410c 9a3412 7c2d12 431407",
    amber: "fffbeb fef3c7 fde68a fcd34d fbbf24 f59e0b d97706 b45309 92400e 78350f 451a03",
    yellow: "fefce8 fef9c3 fef08a fde047 facc15 eab308 ca8a04 a16207 854d0e 713f12 422006",
    lime: "f7fee7 ecfccb d9f99d bef264 a3e635 84cc16 65a30d 4d7c0f 3f6212 365314 1a2e05",
    green: "f0fdf4 dcfce7 bbf7d0 86efac 4ade80 22c55e 16a34a 15803d 166534 14532d 052e16",
    emerald: "ecfdf5 d1fae5 a7f3d0 6ee7b7 34d399 10b981 059669 047857 065f46 064e3b 022c22",
    teal: "f0fdfa ccfbf1 99f6e4 5eead4 2dd4bf 14b8a6 0d9488 0f766e 115e59 134e4a 042f2e",
    cyan: "ecfeff cffafe a5f3fc 67e8f9 22d3ee 06b6d4 0891b2 0e7490 155e75 164e63 083344",
    sky: "f0f9ff e0f2fe bae6fd 7dd3fc 38bdf8 0ea5e9 0284c7 0369a1 075985 0c4a6e 082f49",
    blue: "eff6ff dbeafe bfdbfe 93c5fd 60a5fa 3b82f6 2563eb 1d4ed8 1e40af 1e3a8a 172554",
    indigo: "eef2ff e0e7ff c7d2fe a5b4fc 818cf8 6366f1 4f46e5 4338ca 3730a3 312e81 1e1b4b",
    violet: "f5f3ff ede9fe ddd6fe c4b5fd a78bfa 8b5cf6 7c3aed 6d28d9 5b21b6 4c1d95 2e1065",
    purple: "faf5ff f3e8ff e9d5ff d8b4fe c084fc a855f7 9333ea 7e22ce 6b21a8 581c87 3b0764",
    fuchsia: "fdf4ff fae8ff f5d0fe f0abfc e879f9 d946ef c026d3 a21caf 86198f 701a75 4a044e",
    pink: "fdf2f8 fce7f3 fbcfe8 f9a8d4 f472b6 ec4899 db2777 be185d 9d174d 831843 500724",
    rose: "fff1f2 ffe4e6 fecdd3 fda4af fb7185 f43f5e e11d48 be123c 9f1239 881337 4c0519",
  };

  const COLORS: Record<string, string> = {
    white: "#ffffff",
    black: "#000000",
    transparent: "transparent",
    current: "currentColor",
    inherit: "inherit",
  };
  for (const name of Object.keys(RAW_PALETTE)) {
    const parts = RAW_PALETTE[name].split(" ");
    for (let i = 0; i < SHADES.length; i++) {
      COLORS[name + "-" + SHADES[i]] = "#" + parts[i];
    }
  }

  const BREAKPOINTS: Record<string, [string, number]> = {
    sm: ["640px", 3],
    md: ["768px", 4],
    lg: ["1024px", 5],
    xl: ["1280px", 6],
    "2xl": ["1536px", 7],
  };

  const PSEUDOS: Record<string, string> = {
    hover: ":hover",
    focus: ":focus",
    "focus-visible": ":focus-visible",
    "focus-within": ":focus-within",
    active: ":active",
    disabled: ":disabled",
    checked: ":checked",
    first: ":first-child",
    last: ":last-child",
    odd: ":nth-child(odd)",
    even: ":nth-child(even)",
    placeholder: "::placeholder",
  };

  const TEXT_SIZES: Record<string, string> = {
    xs: "font-size:0.75rem;line-height:1rem",
    sm: "font-size:0.875rem;line-height:1.25rem",
    base: "font-size:1rem;line-height:1.5rem",
    lg: "font-size:1.125rem;line-height:1.75rem",
    xl: "font-size:1.25rem;line-height:1.75rem",
    "2xl": "font-size:1.5rem;line-height:2rem",
    "3xl": "font-size:1.875rem;line-height:2.25rem",
    "4xl": "font-size:2.25rem;line-height:2.5rem",
    "5xl": "font-size:3rem;line-height:1",
    "6xl": "font-size:3.75rem;line-height:1",
    "7xl": "font-size:4.5rem;line-height:1",
    "8xl": "font-size:6rem;line-height:1",
    "9xl": "font-size:8rem;line-height:1",
  };

  const MAX_W: Record<string, string> = {
    none: "none",
    "0": "0px",
    xs: "20rem",
    sm: "24rem",
    md: "28rem",
    lg: "32rem",
    xl: "36rem",
    "2xl": "42rem",
    "3xl": "48rem",
    "4xl": "56rem",
    "5xl": "64rem",
    "6xl": "72rem",
    "7xl": "80rem",
    full: "100%",
    min: "min-content",
    max: "max-content",
    fit: "fit-content",
    prose: "65ch",
    "screen-sm": "640px",
    "screen-md": "768px",
    "screen-lg": "1024px",
    "screen-xl": "1280px",
    "screen-2xl": "1536px",
  };

  const FONT_WEIGHTS: Record<string, string> = {
    thin: "100",
    extralight: "200",
    light: "300",
    normal: "400",
    medium: "500",
    semibold: "600",
    bold: "700",
    extrabold: "800",
    black: "900",
  };

  const LEADING: Record<string, string> = {
    none: "1",
    tight: "1.25",
    snug: "1.375",
    normal: "1.5",
    relaxed: "1.625",
    loose: "2",
  };

  const TRACKING: Record<string, string> = {
    tighter: "-0.05em",
    tight: "-0.025em",
    normal: "0em",
    wide: "0.025em",
    wider: "0.05em",
    widest: "0.1em",
  };

  const RADII: Record<string, string> = {
    none: "0px",
    sm: "0.125rem",
    "": "0.25rem",
    md: "0.375rem",
    lg: "0.5rem",
    xl: "0.75rem",
    "2xl": "1rem",
    "3xl": "1.5rem",
    full: "9999px",
  };

  const SHADOWS: Record<string, string> = {
    "": "0 1px 3px 0 rgba(0,0,0,.1),0 1px 2px -1px rgba(0,0,0,.1)",
    sm: "0 1px 2px 0 rgba(0,0,0,.05)",
    md: "0 4px 6px -1px rgba(0,0,0,.1),0 2px 4px -2px rgba(0,0,0,.1)",
    lg: "0 10px 15px -3px rgba(0,0,0,.1),0 4px 6px -4px rgba(0,0,0,.1)",
    xl: "0 20px 25px -5px rgba(0,0,0,.1),0 8px 10px -6px rgba(0,0,0,.1)",
    "2xl": "0 25px 50px -12px rgba(0,0,0,.25)",
    inner: "inset 0 2px 4px 0 rgba(0,0,0,.05)",
    none: "0 0 #0000",
  };

  const BLURS: Record<string, string> = {
    none: "0",
    sm: "4px",
    "": "8px",
    md: "12px",
    lg: "16px",
    xl: "24px",
    "2xl": "40px",
    "3xl": "64px",
  };

  const GRADIENT_DIRS: Record<string, string> = {
    t: "to top",
    tr: "to top right",
    r: "to right",
    br: "to bottom right",
    b: "to bottom",
    bl: "to bottom left",
    l: "to left",
    tl: "to top left",
  };

  const STATIC: Record<string, string> = {
    flex: "display:flex",
    "inline-flex": "display:inline-flex",
    grid: "display:grid",
    "inline-grid": "display:inline-grid",
    block: "display:block",
    "inline-block": "display:inline-block",
    inline: "display:inline",
    table: "display:table",
    "table-row": "display:table-row",
    "table-cell": "display:table-cell",
    contents: "display:contents",
    hidden: "display:none",
    container: "width:100%",
    "flex-row": "flex-direction:row",
    "flex-row-reverse": "flex-direction:row-reverse",
    "flex-col": "flex-direction:column",
    "flex-col-reverse": "flex-direction:column-reverse",
    "flex-wrap": "flex-wrap:wrap",
    "flex-wrap-reverse": "flex-wrap:wrap-reverse",
    "flex-nowrap": "flex-wrap:nowrap",
    "flex-1": "flex:1 1 0%",
    "flex-auto": "flex:1 1 auto",
    "flex-initial": "flex:0 1 auto",
    "flex-none": "flex:none",
    grow: "flex-grow:1",
    "grow-0": "flex-grow:0",
    shrink: "flex-shrink:1",
    "shrink-0": "flex-shrink:0",
    "items-start": "align-items:flex-start",
    "items-end": "align-items:flex-end",
    "items-center": "align-items:center",
    "items-baseline": "align-items:baseline",
    "items-stretch": "align-items:stretch",
    "justify-normal": "justify-content:normal",
    "justify-start": "justify-content:flex-start",
    "justify-end": "justify-content:flex-end",
    "justify-center": "justify-content:center",
    "justify-between": "justify-content:space-between",
    "justify-around": "justify-content:space-around",
    "justify-evenly": "justify-content:space-evenly",
    "justify-stretch": "justify-content:stretch",
    "content-center": "align-content:center",
    "content-start": "align-content:flex-start",
    "content-end": "align-content:flex-end",
    "content-between": "align-content:space-between",
    "self-auto": "align-self:auto",
    "self-start": "align-self:flex-start",
    "self-end": "align-self:flex-end",
    "self-center": "align-self:center",
    "self-stretch": "align-self:stretch",
    "place-items-center": "place-items:center",
    "place-content-center": "place-content:center",
    "aspect-auto": "aspect-ratio:auto",
    "aspect-square": "aspect-ratio:1/1",
    "aspect-video": "aspect-ratio:16/9",
    static: "position:static",
    fixed: "position:fixed",
    absolute: "position:absolute",
    relative: "position:relative",
    sticky: "position:sticky",
    visible: "visibility:visible",
    invisible: "visibility:hidden",
    "font-sans": 'font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif',
    "font-serif": 'font-family:ui-serif,Georgia,Cambria,"Times New Roman",serif',
    "font-mono": 'font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace',
    italic: "font-style:italic",
    "not-italic": "font-style:normal",
    "tabular-nums": "font-variant-numeric:tabular-nums",
    "normal-nums": "font-variant-numeric:normal",
    "text-left": "text-align:left",
    "text-center": "text-align:center",
    "text-right": "text-align:right",
    "text-justify": "text-align:justify",
    "text-start": "text-align:start",
    "text-end": "text-align:end",
    uppercase: "text-transform:uppercase",
    lowercase: "text-transform:lowercase",
    capitalize: "text-transform:capitalize",
    "normal-case": "text-transform:none",
    truncate: "overflow:hidden;text-overflow:ellipsis;white-space:nowrap",
    "text-ellipsis": "text-overflow:ellipsis",
    "text-clip": "text-overflow:clip",
    underline: "text-decoration-line:underline",
    overline: "text-decoration-line:overline",
    "line-through": "text-decoration-line:line-through",
    "no-underline": "text-decoration-line:none",
    antialiased: "-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale",
    "whitespace-normal": "white-space:normal",
    "whitespace-nowrap": "white-space:nowrap",
    "whitespace-pre": "white-space:pre",
    "whitespace-pre-line": "white-space:pre-line",
    "whitespace-pre-wrap": "white-space:pre-wrap",
    "whitespace-break-spaces": "white-space:break-spaces",
    "break-normal": "overflow-wrap:normal;word-break:normal",
    "break-words": "overflow-wrap:break-word",
    "break-all": "word-break:break-all",
    "break-keep": "word-break:keep-all",
    "list-none": "list-style-type:none",
    "list-disc": "list-style-type:disc",
    "list-decimal": "list-style-type:decimal",
    "list-inside": "list-style-position:inside",
    "list-outside": "list-style-position:outside",
    "overflow-auto": "overflow:auto",
    "overflow-hidden": "overflow:hidden",
    "overflow-clip": "overflow:clip",
    "overflow-visible": "overflow:visible",
    "overflow-scroll": "overflow:scroll",
    "overflow-x-auto": "overflow-x:auto",
    "overflow-x-hidden": "overflow-x:hidden",
    "overflow-x-scroll": "overflow-x:scroll",
    "overflow-y-auto": "overflow-y:auto",
    "overflow-y-hidden": "overflow-y:hidden",
    "overflow-y-scroll": "overflow-y:scroll",
    "border-solid": "border-style:solid",
    "border-dashed": "border-style:dashed",
    "border-dotted": "border-style:dotted",
    "border-double": "border-style:double",
    "border-none": "border-style:none",
    "border-collapse": "border-collapse:collapse",
    "border-separate": "border-collapse:separate",
    "outline-none": "outline:2px solid transparent;outline-offset:2px",
    outline: "outline-style:solid",
    "cursor-auto": "cursor:auto",
    "cursor-default": "cursor:default",
    "cursor-pointer": "cursor:pointer",
    "cursor-wait": "cursor:wait",
    "cursor-text": "cursor:text",
    "cursor-move": "cursor:move",
    "cursor-not-allowed": "cursor:not-allowed",
    "cursor-grab": "cursor:grab",
    "cursor-grabbing": "cursor:grabbing",
    "select-none": "user-select:none",
    "select-text": "user-select:text",
    "select-all": "user-select:all",
    "select-auto": "user-select:auto",
    "pointer-events-none": "pointer-events:none",
    "pointer-events-auto": "pointer-events:auto",
    "appearance-none": "appearance:none",
    resize: "resize:both",
    "resize-none": "resize:none",
    "resize-x": "resize:horizontal",
    "resize-y": "resize:vertical",
    "sr-only": "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border-width:0",
    "not-sr-only": "position:static;width:auto;height:auto;padding:0;margin:0;overflow:visible;clip:auto;white-space:normal",
    "object-contain": "object-fit:contain",
    "object-cover": "object-fit:cover",
    "object-fill": "object-fit:fill",
    "object-none": "object-fit:none",
    "object-scale-down": "object-fit:scale-down",
    "object-center": "object-position:center",
    transition: "transition-property:color,background-color,border-color,text-decoration-color,fill,stroke,opacity,box-shadow,transform,filter,backdrop-filter;transition-timing-function:cubic-bezier(.4,0,.2,1);transition-duration:150ms",
    "transition-all": "transition-property:all;transition-timing-function:cubic-bezier(.4,0,.2,1);transition-duration:150ms",
    "transition-colors": "transition-property:color,background-color,border-color,text-decoration-color,fill,stroke;transition-timing-function:cubic-bezier(.4,0,.2,1);transition-duration:150ms",
    "transition-opacity": "transition-property:opacity;transition-timing-function:cubic-bezier(.4,0,.2,1);transition-duration:150ms",
    "transition-shadow": "transition-property:box-shadow;transition-timing-function:cubic-bezier(.4,0,.2,1);transition-duration:150ms",
    "transition-transform": "transition-property:transform;transition-timing-function:cubic-bezier(.4,0,.2,1);transition-duration:150ms",
    "transition-none": "transition-property:none",
    "ease-linear": "transition-timing-function:linear",
    "ease-in": "transition-timing-function:cubic-bezier(.4,0,1,1)",
    "ease-out": "transition-timing-function:cubic-bezier(0,0,.2,1)",
    "ease-in-out": "transition-timing-function:cubic-bezier(.4,0,.2,1)",
    "animate-none": "animation:none",
    "animate-spin": "animation:tw-spin 1s linear infinite",
    "animate-ping": "animation:tw-ping 1s cubic-bezier(0,0,.2,1) infinite",
    "animate-pulse": "animation:tw-pulse 2s cubic-bezier(.4,0,.6,1) infinite",
    "animate-bounce": "animation:tw-bounce 1s infinite",
    "ring-inset": "--tw-ring-inset:inset",
    "origin-center": "transform-origin:center",
    "origin-top": "transform-origin:top",
    "origin-bottom": "transform-origin:bottom",
    "origin-left": "transform-origin:left",
    "origin-right": "transform-origin:right",
    transform: "transform:translate(var(--tw-translate-x),var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))",
  };

  const TRANSFORM_DECL =
    "transform:translate(var(--tw-translate-x),var(--tw-translate-y)) rotate(var(--tw-rotate)) skewX(var(--tw-skew-x)) skewY(var(--tw-skew-y)) scaleX(var(--tw-scale-x)) scaleY(var(--tw-scale-y))";

  function escapeSelector(cls: string): string {
    return cls.replace(/([^a-zA-Z0-9_-])/g, "\\$1");
  }

  function unwrapArb(v: string): string | null {
    if (v.length >= 2 && v[0] === "[" && v[v.length - 1] === "]") {
      return v.slice(1, -1).replace(/_/g, " ");
    }
    return null;
  }

  function hexToRgba(hex: string, alpha: number): string {
    let h = hex.slice(1);
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    if (h.length !== 6) return hex;
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    return `rgba(${r},${g},${b},${alpha})`;
  }

  function parseAlpha(a: string): number | null {
    const arb = unwrapArb(a);
    if (arb !== null) {
      const n = parseFloat(arb);
      return Number.isFinite(n) ? n : null;
    }
    if (/^\d+(\.\d+)?$/.test(a)) return parseFloat(a) / 100;
    return null;
  }

  function looksLikeColor(v: string): boolean {
    return /^(#|rgb|hsl|oklch|oklab|lab|lch|color|var\(--|transparent$|currentColor$)/i.test(v);
  }

  function parseColor(token: string): string | null {
    let base = token;
    let alphaStr: string | null = null;
    // split opacity modifier outside [...]
    let depth = 0;
    for (let i = 0; i < token.length; i++) {
      const c = token[i];
      if (c === "[") depth++;
      else if (c === "]") depth--;
      else if (c === "/" && depth === 0) {
        base = token.slice(0, i);
        alphaStr = token.slice(i + 1);
        break;
      }
    }
    let col: string | null = COLORS[base] || null;
    if (!col) {
      const arb = unwrapArb(base);
      if (arb && looksLikeColor(arb)) col = arb;
    }
    if (!col) return null;
    if (alphaStr !== null) {
      const alpha = parseAlpha(alphaStr);
      if (alpha === null) return null;
      if (col.startsWith("#")) return hexToRgba(col, alpha);
      if (col === "transparent" || col === "currentColor" || col === "inherit") return col;
      return `color-mix(in srgb,${col} ${Math.round(alpha * 100)}%,transparent)`;
    }
    return col;
  }

  function parseSpacing(v: string, allowAuto = false, allowFraction = false, screenUnit?: string): string | null {
    if (allowAuto && v === "auto") return "auto";
    if (v === "0") return "0px";
    if (v === "px") return "1px";
    if (v === "full") return "100%";
    if (v === "screen" && screenUnit) return screenUnit;
    if (v === "svh") return "100svh";
    if (v === "dvh") return "100dvh";
    if (v === "min") return "min-content";
    if (v === "max") return "max-content";
    if (v === "fit") return "fit-content";
    const arb = unwrapArb(v);
    if (arb !== null) return arb;
    if (allowFraction) {
      const fm = /^(\d+)\/(\d+)$/.exec(v);
      if (fm) {
        const den = parseInt(fm[2], 10);
        if (den > 0) return `${Number(((parseInt(fm[1], 10) / den) * 100).toFixed(6))}%`;
      }
    }
    if (/^\d+(\.\d+)?$/.test(v)) return `${parseFloat(v) * 0.25}rem`;
    return null;
  }

  function negateVal(val: string): string {
    if (val === "0px" || val === "0") return val;
    if (val.startsWith("-")) return val.slice(1);
    return `-${val}`;
  }

  function splitVariants(raw: string): string[] {
    const parts: string[] = [];
    let cur = "";
    let depth = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw[i];
      if (ch === "[") depth++;
      else if (ch === "]") depth--;
      if (ch === ":" && depth === 0) {
        parts.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    parts.push(cur);
    return parts;
  }

  function compileBody(util: string): { decl: string; suffix?: string } | null {
    if (STATIC[util]) return { decl: STATIC[util] };

    // negative prefix
    let neg = false;
    let u = util;
    if (u.startsWith("-")) {
      neg = true;
      u = u.slice(1);
    }

    // spacing: p/px/py/pt/pr/pb/pl/ps/pe and m/mx/my/mt/mr/mb/ml/ms/me
    const spMatch = /^([pm])([xytrblse]?)-(.+)$/.exec(u);
    if (spMatch) {
      const [, kind, dir, valStr] = spMatch;
      const val = parseSpacing(valStr, kind === "m", false);
      if (val !== null) {
        const v = neg ? negateVal(val) : val;
        const prop = kind === "p" ? "padding" : "margin";
        if (dir === "") return { decl: `${prop}:${v}` };
        if (dir === "x") return { decl: `${prop}-left:${v};${prop}-right:${v}` };
        if (dir === "y") return { decl: `${prop}-top:${v};${prop}-bottom:${v}` };
        const map: Record<string, string> = {
          t: "top",
          r: "right",
          b: "bottom",
          l: "left",
          s: "inline-start",
          e: "inline-end",
        };
        return { decl: `${prop}-${map[dir]}:${v}` };
      }
    }

    // gap / gap-x / gap-y
    const gapMatch = /^gap(?:-([xy]))?-(.+)$/.exec(u);
    if (!neg && gapMatch) {
      const val = parseSpacing(gapMatch[2]);
      if (val !== null) {
        const prop = gapMatch[1] === "x" ? "column-gap" : gapMatch[1] === "y" ? "row-gap" : "gap";
        return { decl: `${prop}:${val}` };
      }
    }

    // space-x / space-y
    const spaceMatch = /^space-([xy])-(.+)$/.exec(u);
    if (spaceMatch) {
      const val = parseSpacing(spaceMatch[2]);
      if (val !== null) {
        const v = neg ? negateVal(val) : val;
        const prop = spaceMatch[1] === "x" ? "margin-left" : "margin-top";
        return { decl: `${prop}:${v}`, suffix: " > :not([hidden]) ~ :not([hidden])" };
      }
    }

    // divide-x / divide-y / divide-<color>
    if (!neg && (u === "divide-x" || u === "divide-y" || u.startsWith("divide-"))) {
      if (u === "divide-x") return { decl: "border-left-width:1px", suffix: " > :not([hidden]) ~ :not([hidden])" };
      if (u === "divide-y") return { decl: "border-top-width:1px", suffix: " > :not([hidden]) ~ :not([hidden])" };
      const dm = /^divide-([xy])-(\d+)$/.exec(u);
      if (dm) {
        const prop = dm[1] === "x" ? "border-left-width" : "border-top-width";
        return { decl: `${prop}:${dm[2]}px`, suffix: " > :not([hidden]) ~ :not([hidden])" };
      }
      const dcol = parseColor(u.slice(7));
      if (dcol) return { decl: `border-color:${dcol}`, suffix: " > :not([hidden]) ~ :not([hidden])" };
    }

    // sizing: w, h, size, min-w, max-w, min-h, max-h
    if (!neg) {
      if (u.startsWith("max-w-")) {
        const rest = u.slice(6);
        const val = MAX_W[rest] || parseSpacing(rest, false, true, "100vw");
        if (val) return { decl: `max-width:${val}` };
      }
      if (u.startsWith("min-w-")) {
        const val = parseSpacing(u.slice(6), false, true, "100vw");
        if (val) return { decl: `min-width:${val}` };
      }
      if (u.startsWith("max-h-")) {
        const rest = u.slice(6);
        const val = rest === "none" ? "none" : parseSpacing(rest, false, true, "100vh");
        if (val) return { decl: `max-height:${val}` };
      }
      if (u.startsWith("min-h-")) {
        const val = parseSpacing(u.slice(6), false, true, "100vh");
        if (val) return { decl: `min-height:${val}` };
      }
      if (u.startsWith("w-")) {
        const val = parseSpacing(u.slice(2), true, true, "100vw");
        if (val) return { decl: `width:${val}` };
      }
      if (u.startsWith("h-")) {
        const val = parseSpacing(u.slice(2), true, true, "100vh");
        if (val) return { decl: `height:${val}` };
      }
      if (u.startsWith("size-")) {
        const val = parseSpacing(u.slice(5), true, true);
        if (val) return { decl: `width:${val};height:${val}` };
      }
    }

    // grid-cols, grid-rows, col-span, col-start, col-end, row-span
    if (!neg) {
      const gc = /^grid-cols-(.+)$/.exec(u);
      if (gc) {
        if (gc[1] === "none") return { decl: "grid-template-columns:none" };
        const arb = unwrapArb(gc[1]);
        if (arb) return { decl: `grid-template-columns:${arb}` };
        if (/^\d+$/.test(gc[1])) return { decl: `grid-template-columns:repeat(${gc[1]},minmax(0,1fr))` };
      }
      const gr = /^grid-rows-(.+)$/.exec(u);
      if (gr) {
        if (gr[1] === "none") return { decl: "grid-template-rows:none" };
        const arb = unwrapArb(gr[1]);
        if (arb) return { decl: `grid-template-rows:${arb}` };
        if (/^\d+$/.test(gr[1])) return { decl: `grid-template-rows:repeat(${gr[1]},minmax(0,1fr))` };
      }
      const cs = /^col-span-(.+)$/.exec(u);
      if (cs) {
        if (cs[1] === "full") return { decl: "grid-column:1 / -1" };
        if (/^\d+$/.test(cs[1])) return { decl: `grid-column:span ${cs[1]} / span ${cs[1]}` };
      }
      const cst = /^col-(start|end)-(\d+|auto)$/.exec(u);
      if (cst) return { decl: `grid-column-${cst[1]}:${cst[2]}` };
      const rs = /^row-span-(.+)$/.exec(u);
      if (rs) {
        if (rs[1] === "full") return { decl: "grid-row:1 / -1" };
        if (/^\d+$/.test(rs[1])) return { decl: `grid-row:span ${rs[1]} / span ${rs[1]}` };
      }
    }

    // positioning: inset, inset-x, inset-y, top, right, bottom, left
    const posMatch = /^(inset-x|inset-y|inset|top|right|bottom|left)-(.+)$/.exec(u);
    if (posMatch) {
      const [, edge, valStr] = posMatch;
      const val = parseSpacing(valStr, true, true);
      if (val !== null) {
        const v = neg ? negateVal(val) : val;
        if (edge === "inset") return { decl: `inset:${v}` };
        if (edge === "inset-x") return { decl: `left:${v};right:${v}` };
        if (edge === "inset-y") return { decl: `top:${v};bottom:${v}` };
        return { decl: `${edge}:${v}` };
      }
    }

    // z-index
    const zm = /^z-(.+)$/.exec(u);
    if (zm) {
      if (zm[1] === "auto") return { decl: "z-index:auto" };
      const arb = unwrapArb(zm[1]);
      if (arb) return { decl: `z-index:${neg ? negateVal(arb) : arb}` };
      if (/^\d+$/.test(zm[1])) return { decl: `z-index:${neg ? "-" + zm[1] : zm[1]}` };
    }

    // typography: text-* (size or color or arbitrary)
    if (!neg && u.startsWith("text-")) {
      const rest = u.slice(5);
      if (TEXT_SIZES[rest]) return { decl: TEXT_SIZES[rest] };
      const col = parseColor(rest);
      if (col) return { decl: `color:${col}` };
      const arb = unwrapArb(rest);
      if (arb) return { decl: `font-size:${arb}` };
    }

    if (!neg && u.startsWith("font-")) {
      const rest = u.slice(5);
      if (FONT_WEIGHTS[rest]) return { decl: `font-weight:${FONT_WEIGHTS[rest]}` };
      const arb = unwrapArb(rest);
      if (arb) return { decl: /^\d+$/.test(arb) ? `font-weight:${arb}` : `font-family:${arb}` };
    }

    if (!neg && u.startsWith("leading-")) {
      const rest = u.slice(8);
      if (LEADING[rest]) return { decl: `line-height:${LEADING[rest]}` };
      const arb = unwrapArb(rest);
      if (arb) return { decl: `line-height:${arb}` };
      if (/^\d+(\.\d+)?$/.test(rest)) return { decl: `line-height:${parseFloat(rest) * 0.25}rem` };
    }

    if (u.startsWith("tracking-")) {
      const rest = u.slice(9);
      const val = TRACKING[rest] || unwrapArb(rest);
      if (val) return { decl: `letter-spacing:${neg ? negateVal(val) : val}` };
    }

    const lc = /^line-clamp-(\d+)$/.exec(u);
    if (!neg && lc) {
      return { decl: `overflow:hidden;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:${lc[1]}` };
    }

    // backgrounds & gradients
    if (!neg && u.startsWith("bg-gradient-to-")) {
      const dir = GRADIENT_DIRS[u.slice(15)];
      if (dir) return { decl: `background-image:linear-gradient(${dir},var(--tw-gradient-stops))` };
    }
    if (!neg && u.startsWith("from-")) {
      const col = parseColor(u.slice(5));
      if (col) return { decl: `--tw-gradient-from:${col};--tw-gradient-to:rgba(255,255,255,0);--tw-gradient-stops:var(--tw-gradient-from),var(--tw-gradient-to)` };
    }
    if (!neg && u.startsWith("via-")) {
      const col = parseColor(u.slice(4));
      if (col) return { decl: `--tw-gradient-stops:var(--tw-gradient-from),${col},var(--tw-gradient-to)` };
    }
    if (!neg && u.startsWith("to-")) {
      const col = parseColor(u.slice(3));
      if (col) return { decl: `--tw-gradient-to:${col}` };
    }
    if (!neg && u.startsWith("bg-")) {
      const col = parseColor(u.slice(3));
      if (col) return { decl: `background-color:${col}` };
    }

    // borders: width, directional width, colors
    if (!neg && (u === "border" || u.startsWith("border-"))) {
      if (u === "border") return { decl: "border-width:1px" };
      const rest = u.slice(7);
      if (/^\d+$/.test(rest)) return { decl: `border-width:${rest}px` };
      const bdir = /^([trblxy])(?:-(\d+))?$/.exec(rest);
      if (bdir) {
        const w = (bdir[2] ?? "1") + "px";
        const d = bdir[1];
        if (d === "x") return { decl: `border-left-width:${w};border-right-width:${w}` };
        if (d === "y") return { decl: `border-top-width:${w};border-bottom-width:${w}` };
        const map: Record<string, string> = { t: "top", r: "right", b: "bottom", l: "left" };
        return { decl: `border-${map[d]}-width:${w}` };
      }
      const bdirCol = /^([trbl])-(.+)$/.exec(rest);
      if (bdirCol) {
        const col = parseColor(bdirCol[2]);
        if (col) {
          const map: Record<string, string> = { t: "top", r: "right", b: "bottom", l: "left" };
          return { decl: `border-${map[bdirCol[1]]}-color:${col}` };
        }
      }
      const bcol = parseColor(rest);
      if (bcol) return { decl: `border-color:${bcol}` };
      const arb = unwrapArb(rest);
      if (arb) return { decl: `border-width:${arb}` };
    }

    // rounded
    if (!neg && (u === "rounded" || u.startsWith("rounded-"))) {
      const rest = u === "rounded" ? "" : u.slice(8);
      if (RADII[rest] !== undefined) return { decl: `border-radius:${RADII[rest]}` };
      const arb = unwrapArb(rest);
      if (arb) return { decl: `border-radius:${arb}` };
      const rdir = /^(t|r|b|l|tl|tr|bl|br)(?:-(.+))?$/.exec(rest);
      if (rdir) {
        const r = rdir[2] ? RADII[rdir[2]] || unwrapArb(rdir[2]) : RADII[""];
        if (r) {
          const d = rdir[1];
          if (d === "t") return { decl: `border-top-left-radius:${r};border-top-right-radius:${r}` };
          if (d === "b") return { decl: `border-bottom-left-radius:${r};border-bottom-right-radius:${r}` };
          if (d === "l") return { decl: `border-top-left-radius:${r};border-bottom-left-radius:${r}` };
          if (d === "r") return { decl: `border-top-right-radius:${r};border-bottom-right-radius:${r}` };
          const map: Record<string, string> = { tl: "top-left", tr: "top-right", bl: "bottom-left", br: "bottom-right" };
          return { decl: `border-${map[d]}-radius:${r}` };
        }
      }
    }

    // ring
    if (!neg && (u === "ring" || u.startsWith("ring-"))) {
      const rest = u === "ring" ? "3" : u.slice(5);
      if (/^\d+$/.test(rest)) {
        return { decl: `box-shadow:var(--tw-ring-inset) 0 0 0 calc(${rest}px + var(--tw-ring-offset-width)) var(--tw-ring-color)` };
      }
      if (rest.startsWith("offset-")) {
        const off = rest.slice(7);
        if (/^\d+$/.test(off)) return { decl: `--tw-ring-offset-width:${off}px` };
        const oc = parseColor(off);
        if (oc) return { decl: `--tw-ring-offset-color:${oc}` };
      }
      const rc = parseColor(rest);
      if (rc) return { decl: `--tw-ring-color:${rc}` };
    }

    // shadow
    if (!neg && (u === "shadow" || u.startsWith("shadow-"))) {
      const rest = u === "shadow" ? "" : u.slice(7);
      if (SHADOWS[rest] !== undefined) return { decl: `box-shadow:${SHADOWS[rest]}` };
      const arb = unwrapArb(rest);
      if (arb) return { decl: `box-shadow:${arb}` };
    }

    // opacity
    if (!neg && u.startsWith("opacity-")) {
      const rest = u.slice(8);
      const arb = unwrapArb(rest);
      if (arb) return { decl: `opacity:${arb}` };
      if (/^\d+$/.test(rest)) return { decl: `opacity:${parseInt(rest, 10) / 100}` };
    }

    // blur / backdrop-blur
    if (!neg && (u === "blur" || u.startsWith("blur-"))) {
      const rest = u === "blur" ? "" : u.slice(5);
      const b = BLURS[rest] ?? unwrapArb(rest);
      if (b !== null && b !== undefined) return { decl: `filter:blur(${b})` };
    }
    if (!neg && (u === "backdrop-blur" || u.startsWith("backdrop-blur-"))) {
      const rest = u === "backdrop-blur" ? "" : u.slice(14);
      const b = BLURS[rest] ?? unwrapArb(rest);
      if (b !== null && b !== undefined) return { decl: `backdrop-filter:blur(${b});-webkit-backdrop-filter:blur(${b})` };
    }

    // duration & delay
    if (!neg && u.startsWith("duration-")) {
      const rest = u.slice(9);
      const arb = unwrapArb(rest);
      if (arb) return { decl: `transition-duration:${arb}` };
      if (/^\d+$/.test(rest)) return { decl: `transition-duration:${rest}ms` };
    }
    if (!neg && u.startsWith("delay-")) {
      const rest = u.slice(6);
      const arb = unwrapArb(rest);
      if (arb) return { decl: `transition-delay:${arb}` };
      if (/^\d+$/.test(rest)) return { decl: `transition-delay:${rest}ms` };
    }

    // transforms: scale, translate, rotate
    const sc = /^scale(?:-([xy]))?-(.+)$/.exec(u);
    if (sc) {
      const arb = unwrapArb(sc[2]);
      let v: string | null = arb;
      if (!v && /^\d+$/.test(sc[2])) v = String(parseInt(sc[2], 10) / 100);
      if (v !== null) {
        const sv = neg ? negateVal(v) : v;
        if (sc[1] === "x") return { decl: `--tw-scale-x:${sv};${TRANSFORM_DECL}` };
        if (sc[1] === "y") return { decl: `--tw-scale-y:${sv};${TRANSFORM_DECL}` };
        return { decl: `--tw-scale-x:${sv};--tw-scale-y:${sv};${TRANSFORM_DECL}` };
      }
    }

    const tr = /^translate-([xy])-(.+)$/.exec(u);
    if (tr) {
      const val = parseSpacing(tr[2], false, true);
      if (val !== null) {
        const v = neg ? negateVal(val) : val;
        return { decl: `--tw-translate-${tr[1]}:${v};${TRANSFORM_DECL}` };
      }
    }

    const rot = /^rotate-(.+)$/.exec(u);
    if (rot) {
      const arb = unwrapArb(rot[1]);
      let v: string | null = arb;
      if (!v && /^\d+(\.\d+)?$/.test(rot[1])) v = `${rot[1]}deg`;
      if (v !== null) return { decl: `--tw-rotate:${neg ? negateVal(v) : v};${TRANSFORM_DECL}` };
    }

    // fill / stroke / accent
    if (!neg && u.startsWith("fill-")) {
      const c = parseColor(u.slice(5));
      if (c) return { decl: `fill:${c}` };
    }
    if (!neg && u.startsWith("stroke-")) {
      const rest = u.slice(7);
      if (/^\d+(\.\d+)?$/.test(rest)) return { decl: `stroke-width:${rest}` };
      const c = parseColor(rest);
      if (c) return { decl: `stroke:${c}` };
    }
    if (!neg && u.startsWith("accent-")) {
      const c = parseColor(u.slice(7));
      if (c) return { decl: `accent-color:${c}` };
    }

    return null;
  }

  function compile(rawClass: string): CompiledRule | null {
    const trimmed = rawClass.trim();
    if (!trimmed) return null;
    const parts = splitVariants(trimmed);
    let util = parts.pop() || "";
    if (!util) return null;

    let important = false;
    if (util.startsWith("!")) {
      important = true;
      util = util.slice(1);
    }

    const body = compileBody(util);
    if (!body) return null;

    let decl = body.decl;
    if (important) {
      decl = decl
        .split(";")
        .map((d) => (d.trim() ? `${d}!important` : ""))
        .filter(Boolean)
        .join(";");
    }

    let media: string | null = null;
    let isDark = false;
    let isGroupHover = false;
    let pseudo = "";
    let layer = 0;

    for (const v of parts) {
      if (BREAKPOINTS[v]) {
        media = BREAKPOINTS[v][0];
        if (BREAKPOINTS[v][1] > layer) layer = BREAKPOINTS[v][1];
      } else if (v === "dark") {
        isDark = true;
        if (layer < 2) layer = 2;
      } else if (v === "group-hover") {
        isGroupHover = true;
        if (layer < 1) layer = 1;
      } else if (PSEUDOS[v]) {
        pseudo += PSEUDOS[v];
        if (layer < 1) layer = 1;
      } else {
        return null;
      }
    }

    let sel = "." + escapeSelector(trimmed) + pseudo + (body.suffix || "");
    if (isGroupHover) sel = ".group:hover " + sel;
    if (isDark) sel = ".dark " + sel;

    const rule = `${sel}{${decl}}`;
    return {
      css: media ? `@media (min-width:${media}){${rule}}` : rule,
      layer,
    };
  }

  return { compile };
}

let cachedEngine: { compile: (rawClass: string) => CompiledRule | null } | null = null;

/** Pure helper for tests & inspection: compiles a single Tailwind utility token into CSS. */
export function compileTailwindClass(cls: string): string | null {
  if (!cachedEngine) cachedEngine = createTailwindEngine();
  return cachedEngine.compile(cls)?.css ?? null;
}

/**
 * Self-contained browser script that scans DOM classes into `<style id="rc-tw">` and
 * observes DOM mutations so dynamic React state updates get styled immediately offline.
 */
export function tailwindRuntimeScript(): string {
  return `(function(){
var engine=(${createTailwindEngine.toString()})();
var style=document.getElementById("rc-tw");
if(!style){style=document.createElement("style");style.id="rc-tw";document.head.appendChild(style);}
var buckets=[];
for(var b=0;b<8;b++){var tn=document.createTextNode("");style.appendChild(tn);buckets.push(tn);}
var seen=new Set();
function addClasses(clsStr){
  if(!clsStr||typeof clsStr!=="string")return;
  var tokens=clsStr.trim().split(/\\s+/);
  for(var i=0;i<tokens.length;i++){
    var t=tokens[i];
    if(!t||seen.has(t))continue;
    seen.add(t);
    var res=engine.compile(t);
    if(res)buckets[res.layer].data+=res.css+"\\n";
  }
}
function scanEl(el){
  if(!el||el.nodeType!==1)return;
  var cn=el.getAttribute&&el.getAttribute("class");
  if(cn)addClasses(cn);
  var all=el.querySelectorAll&&el.querySelectorAll("[class]");
  if(all){for(var i=0;i<all.length;i++)addClasses(all[i].getAttribute("class"));}
}
scanEl(document.documentElement);
if(typeof MutationObserver==="function"){
  var obs=new MutationObserver(function(muts){
    for(var i=0;i<muts.length;i++){
      var m=muts[i];
      if(m.type==="attributes"){addClasses(m.target.getAttribute&&m.target.getAttribute("class"));}
      else if(m.addedNodes){for(var j=0;j<m.addedNodes.length;j++)scanEl(m.addedNodes[j]);}
    }
  });
  obs.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeFilter:["class"]});
}
window.__rcTwScan=function(){scanEl(document.documentElement);};
})();`;
}

/** Compact offline `clsx` + `tailwind-merge` shims for React artifact `require()`. */
export function classUtilShimsScript(): string {
  return `
  function clsx() {
    var out = [];
    for (var i = 0; i < arguments.length; i++) {
      var a = arguments[i];
      if (!a) continue;
      var t = typeof a;
      if (t === "string" || t === "number") { out.push(String(a)); }
      else if (Array.isArray(a)) { var r = clsx.apply(null, a); if (r) out.push(r); }
      else if (t === "object") { var ks = Object.keys(a); for (var j = 0; j < ks.length; j++) { if (a[ks[j]]) out.push(ks[j]); } }
    }
    return out.join(" ");
  }
  clsx.clsx = clsx; clsx.default = clsx; clsx.__esModule = true;

  function twGroup(tok) {
    var idx = tok.lastIndexOf(":");
    var pfx = idx >= 0 ? tok.slice(0, idx + 1) : "";
    var u = idx >= 0 ? tok.slice(idx + 1) : tok;
    if (u[0] === "!") u = u.slice(1);
    if (u[0] === "-") u = u.slice(1);
    if (/^(block|inline-block|inline|flex|inline-flex|grid|inline-grid|table|hidden|contents)$/.test(u)) return pfx + "display";
    if (/^(static|fixed|absolute|relative|sticky)$/.test(u)) return pfx + "pos";
    if (/^(flex-row|flex-row-reverse|flex-col|flex-col-reverse)$/.test(u)) return pfx + "flex-dir";
    if (/^(flex-wrap|flex-wrap-reverse|flex-nowrap)$/.test(u)) return pfx + "flex-wrap";
    if (/^(flex-1|flex-auto|flex-initial|flex-none)$/.test(u)) return pfx + "flex";
    if (/^text-(left|center|right|justify|start|end)$/.test(u)) return pfx + "text-align";
    if (/^text-(xs|sm|base|lg|xl|[2-9]xl|\\[[^#].*\\])$/.test(u)) return pfx + "text-size";
    if (/^text-/.test(u)) return pfx + "text-color";
    if (/^font-(sans|serif|mono)$/.test(u)) return pfx + "font-fam";
    if (/^font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/.test(u)) return pfx + "font-w";
    if (/^bg-gradient-/.test(u)) return pfx + "bg-grad";
    if (/^bg-/.test(u)) return pfx + "bg-color";
    if (/^rounded(?:-(none|sm|md|lg|xl|2xl|3xl|full|\\[.*\\]))?$/.test(u)) return pfx + "rounded";
    if (/^shadow(?:-(sm|md|lg|xl|2xl|inner|none|\\[.*\\]))?$/.test(u)) return pfx + "shadow";
    if (/^border(?:-(0|2|4|8|\\[.*\\]))?$/.test(u)) return pfx + "border-w";
    if (/^border-(solid|dashed|dotted|double|none)$/.test(u)) return pfx + "border-s";
    if (/^border-(?!t-|r-|b-|l-|x-|y-)/.test(u)) return pfx + "border-c";
    var m = /^(p[xytrblse]?|m[xytrblse]?|w|h|size|min-w|max-w|min-h|max-h|gap|gap-x|gap-y|space-x|space-y|justify|items|self|content|opacity|z|inset|inset-x|inset-y|top|right|bottom|left|leading|tracking|overflow|overflow-x|overflow-y|cursor|duration|delay|scale|rotate|translate-x|translate-y|grid-cols|col-span|from|via|to|ring)-/.exec(u);
    return m ? pfx + m[1] : null;
  }
  function twMerge() {
    var flat = clsx.apply(null, arguments);
    if (!flat) return "";
    var toks = flat.trim().split(/\\s+/);
    var out = [];
    var seen = Object.create(null);
    for (var i = toks.length - 1; i >= 0; i--) {
      var tok = toks[i];
      if (!tok) continue;
      var g = twGroup(tok);
      var key = g || ("=" + tok);
      if (seen[key]) continue;
      seen[key] = true;
      out.push(tok);
    }
    return out.reverse().join(" ");
  }
  var twMergeMod = { __esModule: true, default: twMerge, twMerge: twMerge, twJoin: clsx, extendTailwindMerge: function () { return twMerge; } };
`;
}
