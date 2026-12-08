// @mention and /slash trigger detection and replacement (pure; no React, no stores).

export type TriggerKind = "mention" | "slash";

export interface Trigger {
  kind: TriggerKind;
  /** text typed after "@" or "/" */
  query: string;
  /** index of the "@" or "/" */
  start: number;
  /** end of the token being completed (exclusive; extends past the caret over the rest of the word) */
  end: number;
}

const SLASH_RE = /^\/([\p{L}\p{N}_.-]*)$/u;
const MENTION_RE = /(^|\s)@([^\s@]*)$/;
const WORD_TAIL = /^[^\s@]*/;

/**
 * Finds the completion trigger at `caret`:
 * - slash: the whole text before the caret is "/name" (start of the composer, single word);
 * - mention: "@query" at the start or after whitespace.
 */
export function detectTrigger(text: string, caret: number, opts: { slash?: boolean; mention?: boolean } = {}): Trigger | null {
  const c = Math.max(0, Math.min(caret, text.length));
  const before = text.slice(0, c);
  const tail = WORD_TAIL.exec(text.slice(c))?.[0].length ?? 0;
  if (opts.slash !== false) {
    const m = SLASH_RE.exec(before);
    if (m) return { kind: "slash", query: m[1], start: 0, end: c + tail };
  }
  if (opts.mention !== false) {
    const m = MENTION_RE.exec(before);
    if (m) {
      const q = m[2];
      return { kind: "mention", query: q, start: c - q.length - 1, end: c + tail };
    }
  }
  return null;
}

export interface Completion {
  text: string;
  caret: number;
}

function replaceRange(text: string, start: number, end: number, insert: string): Completion {
  return { text: text.slice(0, start) + insert + text.slice(end), caret: start + insert.length };
}

/** Replaces the mention token with "@path " (no trailing space for folders ending in "/", so the user can keep drilling). */
export function applyMention(text: string, t: Trigger, path: string): Completion {
  const folder = path.endsWith("/") || path.endsWith("\\");
  const next = text.charAt(t.end);
  const space = folder || next === " " || next === "\n" ? "" : " ";
  const r = replaceRange(text, t.start, t.end, `@${path}${space}`);
  // when a space already follows, move the caret past it
  if (!folder && space === "" && next === " ") r.caret += 1;
  return r;
}

/** Replaces the slash token with "/name " (ready for arguments). */
export function applySlash(text: string, t: Trigger, name: string): Completion {
  const rest = text.slice(t.end).replace(/^ +/, "");
  const insert = `/${name} `;
  return { text: insert + rest, caret: insert.length };
}

/** Inserts `snippet` at the selection, padding with a space when it would glue onto a previous word. */
export function insertAt(text: string, selStart: number, selEnd: number, snippet: string): Completion {
  const s = Math.max(0, Math.min(selStart, text.length));
  const e = Math.max(s, Math.min(selEnd, text.length));
  const pre = text.slice(0, s);
  const pad = pre && !/\s$/.test(pre) && !/^\s/.test(snippet) ? " " : "";
  return replaceRange(text, s, e, pad + snippet);
}

/** The mentioned paths in a message ("@src/app.ts"), unique, folders excluded. */
export function mentionedPaths(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/(?:^|\s)@([^\s@]+)/g)) {
    const p = m[1];
    if (p.endsWith("/") || p.endsWith("\\")) continue;
    if (!out.includes(p)) out.push(p);
  }
  return out;
}
