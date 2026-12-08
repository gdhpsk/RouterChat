/**
 * Quick window answer state (pure reducer, unit-tested). The first `quick:delta` / `quick:done` after an ask
 * adopts that conversation; later events for other conversations are ignored.
 */
import type { QuickDeltaPayload, QuickDonePayload } from "./protocol";

export type QuickPhase = "idle" | "waiting" | "streaming" | "done" | "error";

export interface QuickTurn {
  question: string;
  answer: string;
}

export interface QuickState {
  phase: QuickPhase;
  question: string;
  convId: string | null;
  answer: string;
  error: string | null;
  turns: QuickTurn[];
}

export const initialQuickState: QuickState = {
  phase: "idle",
  question: "",
  convId: null,
  answer: "",
  error: null,
  turns: [],
};

export type QuickEvent =
  | { type: "ask"; question: string; convId?: string | null }
  | { type: "delta"; payload: QuickDeltaPayload }
  | { type: "done"; payload: QuickDonePayload }
  | { type: "reset" };

/** Quotes clipboard text and inserts it into the current prompt without losing existing input. */
export function quoteClipboardText(current: string, clip: string): string {
  const cleaned = clip.replace(/\r\n?/g, "\n").trimEnd();
  if (!cleaned.trim()) return current;
  const quoted = cleaned
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
  const base = current.trimEnd();
  return base ? `${base}\n\n${quoted}\n\n` : `${quoted}\n\n`;
}

function accepts(s: QuickState, convId: string): boolean {
  if (s.convId) return s.convId === convId;
  // nothing adopted yet: only while an ask is outstanding (or a reloaded window catching up)
  return s.phase === "waiting" || s.phase === "idle";
}

export function reduceQuick(s: QuickState, e: QuickEvent): QuickState {
  switch (e.type) {
    case "reset":
      return initialQuickState;
    case "ask": {
      const keep = typeof e.convId === "string" && e.convId.length > 0 && e.convId === s.convId;
      const turns = keep
        ? s.question || s.answer
          ? [...s.turns, { question: s.question, answer: s.answer }]
          : s.turns
        : [];
      return {
        phase: "waiting",
        question: e.question,
        convId: keep ? s.convId : e.convId || null,
        answer: "",
        error: null,
        turns,
      };
    }
    case "delta": {
      const p = e.payload;
      if (!p || typeof p.convId !== "string" || typeof p.content !== "string" || !accepts(s, p.convId)) return s;
      if (s.phase === "done" || s.phase === "error") return s.convId === p.convId ? { ...s, answer: p.content } : s;
      return { ...s, convId: p.convId, answer: p.content, phase: "streaming" };
    }
    case "done": {
      const p = e.payload;
      if (!p || typeof p.convId !== "string") return s;
      // "" = the conversation couldn't be created (no key, no model…)
      if (p.convId === "") return s.phase === "waiting" ? { ...s, phase: "error", error: p.error || "Something went wrong." } : s;
      if (!accepts(s, p.convId)) return s;
      return p.error
        ? { ...s, convId: p.convId, phase: "error", error: p.error }
        : { ...s, convId: p.convId, phase: "done", error: null };
    }
  }
}
