// Lazy syntax highlighting (performance.md §6.2): lowlight core with no grammars in the entry chunk;
// every highlight.js grammar is its own chunk loaded on demand through import.meta.glob.
import { createElement, type ReactNode } from "react";
import { createLowlight } from "lowlight";
import { hashKey } from "../model/hash";
import { Lru } from "./lru";

type LanguageFn = Parameters<ReturnType<typeof createLowlight>["register"]>[1];
type Loader = () => Promise<{ default: LanguageFn }>;

export const lowlight = createLowlight();

const loaders = import.meta.glob(["/node_modules/highlight.js/es/languages/*.js", "!/node_modules/highlight.js/es/languages/*.js.js"]) as Record<string, Loader>;
const PREFIX = "/node_modules/highlight.js/es/languages/";

/** fence label → grammar file name */
const ALIAS: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript", node: "javascript",
  py: "python", python3: "python", py3: "python", gyp: "python",
  sh: "bash", shell: "bash", zsh: "bash", console: "bash", shellsession: "shell",
  ps: "powershell", ps1: "powershell", psm1: "powershell", pwsh: "powershell",
  rs: "rust", golang: "go", yml: "yaml", md: "markdown", mkd: "markdown",
  "c++": "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", h: "c",
  cs: "csharp", "c#": "csharp", fs: "fsharp", "f#": "fsharp",
  html: "xml", htm: "xml", xhtml: "xml", svg: "xml", rss: "xml", atom: "xml", plist: "xml", vue: "xml",
  kt: "kotlin", kts: "kotlin", rb: "ruby", pl: "perl", pm: "perl", jsonc: "json", json5: "json",
  dockerfile: "dockerfile", docker: "dockerfile", bat: "dos", cmd: "dos", batch: "dos",
  tex: "latex", toml: "ini", conf: "ini", cfg: "ini", proto: "protobuf", gql: "graphql",
  objc: "objectivec", "objective-c": "objectivec", ex: "elixir", exs: "elixir", erl: "erlang",
  hs: "haskell", ml: "ocaml", clj: "clojure", scss: "scss", sass: "scss", text: "plaintext", txt: "plaintext",
  plain: "plaintext", diff: "diff", patch: "diff", make: "makefile", mk: "makefile", tf: "plaintext", hcl: "plaintext",
};

/** grammar names that are not highlighted (plain text) */
const PLAIN = new Set(["plaintext", "text", "txt", "plain", "output", "log", ""]);

/** Grammar file name for a fence label, or null when no grammar exists. */
export function grammarFor(lang: string | undefined): string | null {
  if (!lang) return null;
  const l = lang.trim().toLowerCase();
  if (PLAIN.has(l)) return null;
  const name = ALIAS[l] ?? l;
  if (PLAIN.has(name)) return null;
  if (lowlight.registered(name)) return name;
  return loaders[`${PREFIX}${name}.js`] ? name : null;
}

export function isGrammarLoaded(lang: string | undefined): boolean {
  const name = grammarFor(lang);
  return !!name && lowlight.registered(name);
}

const inflight = new Map<string, Promise<string | null>>();
const listeners = new Set<() => void>();
let version = 0;

/** Bumped whenever a grammar finishes loading (for hooks that re-highlight). */
export function grammarVersion(): number {
  return version;
}
export function onGrammarLoaded(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** Load the grammar for `lang` (and remember it). Resolves with the registered name or null. */
export function ensureLanguage(lang: string | undefined): Promise<string | null> {
  const name = grammarFor(lang);
  if (!name) return Promise.resolve(null);
  if (lowlight.registered(name)) return Promise.resolve(name);
  let p = inflight.get(name);
  if (!p) {
    const load = loaders[`${PREFIX}${name}.js`];
    p = load()
      .then((mod) => {
        if (!lowlight.registered(name)) lowlight.register(name, mod.default);
        version++;
        for (const l of [...listeners]) l();
        return name;
      })
      .catch((e: unknown) => {
        console.warn(`[highlight] couldn't load grammar ${name}`, e);
        inflight.delete(name);
        return null;
      });
    inflight.set(name, p);
  }
  return p;
}

/* hast (lowlight output) → React elements */
interface HastText {
  type: "text";
  value: string;
}
interface HastElement {
  type: "element";
  tagName: string;
  properties?: { className?: string[] | string };
  children: HastNode[];
}
type HastNode = HastText | HastElement | { type: string; children?: HastNode[] };

function toReact(nodes: HastNode[], prefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    if (n.type === "text") out.push((n as HastText).value);
    else if (n.type === "element") {
      const el = n as HastElement;
      const cls = el.properties?.className;
      out.push(
        createElement(
          el.tagName,
          { key: `${prefix}${i}`, className: Array.isArray(cls) ? cls.join(" ") : cls },
          ...toReact(el.children ?? [], `${prefix}${i}.`),
        ),
      );
    } else if ("children" in n && n.children) out.push(...toReact(n.children, `${prefix}${i}.`));
  }
  return out;
}

const cache = new Lru<string, ReactNode[]>(200);

/** Highlighted React nodes for `code`, or null when the grammar isn't loaded (caller renders plain text). */
export function highlightCode(code: string, lang: string | undefined): ReactNode[] | null {
  const name = grammarFor(lang);
  if (!name || !lowlight.registered(name)) return null;
  const key = `${name}:${hashKey(code)}`;
  const hit = cache.get(key);
  if (hit) return hit;
  try {
    const tree = lowlight.highlight(name, code);
    const nodes = toReact(tree.children as HastNode[], "h");
    cache.set(key, nodes);
    return nodes;
  } catch {
    return null;
  }
}

/** Highlight with a known registered grammar name (auto-detect results). */
export function highlightRegistered(code: string, name: string): ReactNode[] | null {
  if (!lowlight.registered(name)) return null;
  return highlightCode(code, name);
}

/** Preload the common grammars at idle (performance.md §6.2). */
export function preloadCommonGrammars(): void {
  const common = ["typescript", "javascript", "python", "bash", "powershell", "json", "rust", "xml", "css", "sql", "yaml"];
  const run = () => {
    for (const l of common) void ensureLanguage(l);
  };
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (ric) ric(run, { timeout: 5000 });
  else setTimeout(run, 2000);
}
