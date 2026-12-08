// Lazy Markdown runtime pieces: KaTeX (rehype-katex + CSS) on the first block with math (performance.md §6.3).
import type { Options } from "react-markdown";

type PluggableList = NonNullable<Options["rehypePlugins"]>;

type RehypeKatex = (typeof import("rehype-katex"))["default"];

let katex: RehypeKatex | null = null;
let loading: Promise<void> | null = null;
let failed = false;
const listeners = new Set<() => void>();

export function katexReady(): boolean {
  return katex !== null;
}
export function katexFailed(): boolean {
  return failed;
}

export function onKatexLoaded(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function loadKatex(): Promise<void> {
  if (!loading) {
    loading = Promise.all([import("rehype-katex"), import("katex/dist/katex.min.css")])
      .then(([m]) => {
        katex = m.default;
      })
      .catch((e: unknown) => {
        failed = true;
        console.warn("[markdown] KaTeX failed to load", e);
      })
      .finally(() => {
        for (const l of [...listeners]) l();
      });
  }
  return loading;
}

/** rehype plugins for a closed block (KaTeX only when loaded and the block has math). */
export function rehypeFor(hasMath: boolean): PluggableList {
  if (hasMath && katex) return [[katex, { throwOnError: false, strict: false, output: "htmlAndMathml" }]];
  return [];
}

const MATH_RE = /(^|[^\\])\$[^$\n]+\$|\$\$|\\\(|\\\[/;
/** quick test used to decide whether a block needs KaTeX */
export function looksLikeMath(text: string): boolean {
  return MATH_RE.test(text);
}

/** Convert \( \) and \[ \] LaTeX delimiters to $ / $$ outside code (port of v0.3 utils.normalizeMath; per block). */
export function normalizeMath(src: string): string {
  if (!src.includes("\\(") && !src.includes("\\[")) return src;
  const parts = src.split(/(```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*`)/g);
  return parts
    .map((p, i) =>
      i % 2 === 1
        ? p
        : p.replace(/\\\[([\s\S]+?)\\\]/g, (_, m: string) => `\n$$\n${m.trim()}\n$$\n`).replace(/\\\(([\s\S]+?)\\\)/g, (_, m: string) => `$${m.trim()}$`),
    )
    .join("");
}
