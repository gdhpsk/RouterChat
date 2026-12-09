// Lightweight "changed" counting shared by the entry-reachable registration (pane badge) and the lazy editor.
// Depends only on the params schema/state (no provider definitions), so it stays cheap in the entry chunk.
import type { Dialect, ParamState } from "../core/types";
import { DEFAULT_ON, PARAMS, PARAM_BY_KEY } from "../params/schema";
import { parseExtraBody } from "../params/state";

export function valueEquals(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b) return false;
  if (a && b && typeof a === "object") {
    try {
      return JSON.stringify(a) === JSON.stringify(b);
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * A parameter is "set" (changed from Auto) when it is sent with a user-chosen value.
 * Ordinary params: `enabled[key]`. Params that are on by default (stream, usage.include): set when the value differs
 * from the default or when the user turned them off (not sent).
 */
export function isSet(state: ParamState, key: string): boolean {
  const spec = PARAM_BY_KEY[key];
  const on = state.enabled?.[key] === true;
  if (spec && DEFAULT_ON.has(key)) return !on || !valueEquals(state.values?.[key], spec.default);
  return on;
}

/** Extra body counts as set when it parses to a non-empty object, or holds invalid (non-blank) text. */
export function extraBodySet(text: string | undefined): boolean {
  const t = (text ?? "").trim();
  if (!t) return false;
  try {
    return Object.keys(parseExtraBody(t)).length > 0;
  } catch {
    return true;
  }
}

/** Total number of changed parameters (badge on the Tune tab), extra body counted as one. */
export function countChanged(state: ParamState | undefined | null): number {
  if (!state) return 0;
  let n = 0;
  for (const p of PARAMS) if (isSet(state, p.key)) n++;
  if (extraBodySet(state.extraBody)) n++;
  return n;
}

const countCache = new WeakMap<object, number>();
/** Memoized countChanged by state identity (cheap enough for the pane badge). */
export function countChangedCached(state: ParamState | undefined | null): number {
  if (!state) return 0;
  const hit = countCache.get(state);
  if (hit !== undefined) return hit;
  const n = countChanged(state);
  countCache.set(state, n);
  return n;
}

export const DIALECT_LABEL: Record<Dialect, string> = {
  "openai-chat": "Chat Completions",
  "openai-responses": "Responses",
  anthropic: "Messages",
  gemini: "Gemini",
  decisions: "Decisions",
  speech: "Speech (TTS)",
  transcription: "Transcription (STT)",
  embeddings: "Embeddings",
  rerank: "Rerank",
  video: "Video",
  image: "Image",
};
