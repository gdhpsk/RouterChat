// Idle language auto-detection for unlabelled fences (§3.6): restricted to a fixed list of common grammars,
// loaded lazily together on the first unlabelled fence, results cached by content hash. Never runs on the
// streaming tail (callers only use it for closed blocks).
import { hashKey } from "../model/hash";
import { ensureLanguage, lowlight } from "./highlight";
import { Lru } from "./lru";

/** grammars considered by auto-detection (xml covers HTML) */
export const AUTO_LANGS = [
  "typescript", "javascript", "json", "python", "bash", "powershell", "rust", "go", "java", "cpp", "csharp", "xml", "css", "sql", "yaml",
] as const;

/** blocks larger than this are never auto-detected */
export const AUTO_MAX_CHARS = 4096;
/** minimum highlight.js relevance to accept a guess */
export const AUTO_MIN_RELEVANCE = 4;

export interface AutoDetector {
  /** cached result: string = language, null = detected as plain, undefined = not computed yet */
  peek(code: string): string | null | undefined;
  detect(code: string): Promise<string | null>;
  /** number of real detector runs (tests, perf HUD) */
  runs(): number;
}

/** Wraps a detector with a content-hash LRU cache and in-flight de-duplication. */
export function createAutoDetector(run: (code: string) => Promise<string | null> | string | null, max = 500): AutoDetector {
  const cache = new Lru<string, string | null>(max);
  const pending = new Map<string, Promise<string | null>>();
  let count = 0;
  return {
    peek(code) {
      if (!code.trim() || code.length > AUTO_MAX_CHARS) return null;
      const k = hashKey(code);
      return cache.has(k) ? (cache.get(k) as string | null) : undefined;
    },
    detect(code) {
      if (!code.trim() || code.length > AUTO_MAX_CHARS) return Promise.resolve(null);
      const k = hashKey(code);
      if (cache.has(k)) return Promise.resolve(cache.get(k) as string | null);
      let p = pending.get(k);
      if (!p) {
        count++;
        p = Promise.resolve()
          .then(() => run(code))
          .catch(() => null)
          .then((lang) => {
            cache.set(k, lang ?? null);
            pending.delete(k);
            return lang ?? null;
          });
        pending.set(k, p);
      }
      return p;
    },
    runs: () => count,
  };
}

let grammarsReady: Promise<void> | null = null;

/** Loads the auto-detect grammar set (once). */
export function loadAutoGrammars(): Promise<void> {
  if (!grammarsReady) grammarsReady = Promise.all(AUTO_LANGS.map((l) => ensureLanguage(l))).then(() => undefined);
  return grammarsReady;
}

const SIGNATURES: [string, RegExp, RegExp?][] = [
  // [language, must match, must not match]
  ["python", /^(\s*(def|class)\s+\w+.*:\s*$|\s*from\s+[\w.]+\s+import\s|\s*import\s+[\w.]+\s*$|\s*if\s+__name__\s*==)/m, /[;{}]\s*$/m],
  ["go", /^\s*package\s+\w+\s*$[\s\S]*\bfunc\b/m],
  ["rust", /\bfn\s+\w+\s*(<[^>]*>)?\(|\blet\s+mut\b|\bimpl\b[^\n]*\{|\bpub\s+(fn|struct|enum)\b/],
  ["sql", /^\s*(SELECT|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|CREATE\s+(TABLE|INDEX|VIEW)|WITH\s+\w+\s+AS)\b/im],
  ["powershell", /\b(Get|Set|New|Remove|Write|Invoke|Start|Stop|Test)-[A-Z]\w+|\$env:\w+|-ErrorAction\b/],
  ["bash", /^\s*(\$ )?(npm|npx|pnpm|yarn|git|cd|ls|sudo|apt(-get)?|brew|pip3?|curl|wget|docker|cargo|export|echo|mkdir|chmod)\b/m, /[;{}]\s*$/m],
  ["java", /\bpublic\s+static\s+void\s+main\b|\bSystem\.out\./],
  ["csharp", /^\s*using\s+System\b|\bnamespace\s+[\w.]+\s*[{;]|\bConsole\.Write/m],
  ["cpp", /^\s*#include\s*[<"]|\bstd::/m],
  ["typescript", /^\s*(export\s+)?(interface|type)\s+\w+[^\n]*[={]|:\s*(string|number|boolean)\b|\bas\s+const\b/m],
  ["javascript", /\b(const|let|var)\s+\w+\s*=|=>|\bfunction\s+\w*\s*\(|\bconsole\.log\(|\brequire\(|^\s*import\s+.+\s+from\s+['"]/m],
  ["css", /^[^{}]*[.#]?[\w-]+\s*\{[^{}]*:[^{}]*;[^{}]*\}/, /\bfunction\b|=>/],
];

/** Strong, cheap signatures checked before highlight.js scoring (which is weak on short snippets). */
export function heuristicLanguage(code: string): string | null {
  const t = code.trim();
  if (!t) return null;
  if (/^[[{]/.test(t)) {
    try {
      JSON.parse(t);
      return "json";
    } catch {
      /* not JSON */
    }
  }
  if (/^<(!doctype|\?xml|[a-z][\w:-]*[\s>/])/i.test(t)) return "xml";
  if (/^#!.*\b(ba|z)?sh\b/.test(t)) return "bash";
  for (const [lang, must, mustNot] of SIGNATURES) if (must.test(t) && !(mustNot && mustNot.test(t))) return lang;
  const lines = t.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith("#"));
  if (lines.length >= 2 && lines.every((l) => /^\s*(-\s+)?[\w.-]+:(\s|$)|^\s*-\s+\S/.test(l))) return "yaml";
  return null;
}

/** Heuristics first, then highlight.js auto-detection over the fixed subset. */
export async function detectLanguage(code: string): Promise<string | null> {
  const quick = heuristicLanguage(code);
  if (quick) {
    await ensureLanguage(quick);
    return quick;
  }
  await loadAutoGrammars();
  const subset = AUTO_LANGS.filter((l) => lowlight.registered(l));
  if (!subset.length) return null;
  const tree = lowlight.highlightAuto(code, { subset });
  const data = tree.data as { language?: string; relevance?: number } | undefined;
  if (!data?.language || (data.relevance ?? 0) < AUTO_MIN_RELEVANCE) return null;
  // highlight.js' CSS grammar scores highly on almost anything; require a declaration block
  if (data.language === "css" && !/\{[^{}]*:[^{}]*\}/.test(code)) return null;
  return data.language;
}

export const autoDetector: AutoDetector = createAutoDetector(detectLanguage);

/** Schedules detection in an idle callback; resolves with the language (or null). */
export function detectWhenIdle(code: string): Promise<string | null> {
  const cached = autoDetector.peek(code);
  if (cached !== undefined) return Promise.resolve(cached);
  return new Promise((resolve) => {
    const go = () => void autoDetector.detect(code).then(resolve);
    const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
    if (ric) ric(go, { timeout: 2000 });
    else setTimeout(go, 50);
  });
}
