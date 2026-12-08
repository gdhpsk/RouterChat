// Reasoning helpers: think-tag splitting, cross-provider reasoning_details filtering, effort clamping.
import type { ChatMessage, ProviderId, ReasoningDetail, ReasoningFormat } from "../core/types";

/* ───────────── <think> / <thought> splitter */

const OPENERS: { open: string; close: string }[] = [
  { open: "<think>", close: "</think>" },
  { open: "<thought>", close: "</thought>" },
];

/**
 * Incremental splitter for models that put their reasoning in the content inside a leading
 * `<think>…</think>` (or Gemini-compat `<thought>…</thought>`) block. Tags may be split across chunks.
 * Only a block at the very start of the content (after whitespace) counts, so a model writing "<think>" in
 * prose is not misparsed.
 */
export class ThinkTagSplitter {
  private mode: "start" | "think" | "content" = "start";
  private buf = "";
  private close = "";
  private trimLead = false;

  push(text: string): { content: string; reasoning: string } {
    this.buf += text;
    let content = "";
    let reasoning = "";
    for (;;) {
      if (this.mode === "start") {
        const t = this.buf.replace(/^\s+/, "");
        if (!t) break; // only whitespace so far
        const hit = OPENERS.find((o) => t.startsWith(o.open));
        if (hit) {
          this.mode = "think";
          this.close = hit.close;
          this.buf = t.slice(hit.open.length);
          continue;
        }
        if (OPENERS.some((o) => o.open.startsWith(t))) break; // partial opener, wait for more
        this.mode = "content";
        continue;
      }
      if (this.mode === "think") {
        const idx = this.buf.indexOf(this.close);
        if (idx >= 0) {
          reasoning += this.buf.slice(0, idx);
          this.buf = this.buf.slice(idx + this.close.length);
          this.mode = "content";
          this.trimLead = true;
          continue;
        }
        const keep = partialSuffix(this.buf, this.close);
        reasoning += this.buf.slice(0, this.buf.length - keep);
        this.buf = this.buf.slice(this.buf.length - keep);
        break;
      }
      // content
      let out = this.buf;
      this.buf = "";
      if (this.trimLead) {
        out = out.replace(/^\s+/, "");
        if (out) this.trimLead = false;
      }
      content += out;
      break;
    }
    return { content, reasoning };
  }

  /** Flushes buffered text (an unterminated think block is returned as reasoning). */
  end(): { content: string; reasoning: string } {
    const buf = this.buf;
    this.buf = "";
    if (this.mode === "think") return { content: "", reasoning: buf };
    if (this.mode === "start") return { content: buf.replace(/^\s+/, "") ? buf : "", reasoning: "" };
    return { content: this.trimLead ? buf.replace(/^\s+/, "") : buf, reasoning: "" };
  }

  /** True once a think block was seen. */
  get sawThink(): boolean {
    return this.close !== "";
  }
}

/** Length of the longest suffix of `s` that is a proper prefix of `tag`. */
function partialSuffix(s: string, tag: string): number {
  const max = Math.min(s.length, tag.length - 1);
  for (let n = max; n > 0; n--) if (tag.startsWith(s.slice(s.length - n))) return n;
  return 0;
}

/* ───────────── reasoning_details across providers */

/** Provider that produced a stored message (v0.3 messages predate multi-provider and came from OpenRouter). */
export function messageProviderId(m: Pick<ChatMessage, "stats">): ProviderId {
  return m.stats?.providerId ?? "openrouter";
}

/**
 * Keeps a message's reasoningDetails only when it was produced by the target provider, or (optionally) when a
 * detail's format is one the target accepts. Prevents foreign signatures (a 400 on Anthropic) after a model switch.
 */
export function filterReasoningDetails(
  m: Pick<ChatMessage, "stats" | "reasoningDetails">,
  targetProviderId: ProviderId,
  acceptsForeign?: (format: ReasoningFormat) => boolean,
): ReasoningDetail[] {
  const details = m.reasoningDetails ?? [];
  if (!details.length) return [];
  if (messageProviderId(m) === targetProviderId) return details;
  return acceptsForeign ? details.filter((d) => acceptsForeign(d.format)) : [];
}

/** Concatenated plain reasoning text of a given format (e.g. DeepSeek reasoning_content echo). */
export function detailsText(details: readonly ReasoningDetail[], format: ReasoningFormat): string {
  return details
    .filter((d) => d.format === format)
    .map((d) => (d.type === "reasoning.text" ? d.text : d.type === "reasoning.summary" ? d.summary : ""))
    .join("");
}

/** Ensures each detail carries a format tag (OpenRouter sends them; older data may not). */
export function tagDetails(list: unknown[], fallback: ReasoningFormat): ReasoningDetail[] {
  const out: ReasoningDetail[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const d = raw as Record<string, unknown>;
    const format = (typeof d.format === "string" ? d.format : fallback) as ReasoningFormat;
    if (d.type === "reasoning.text" || d.type === "reasoning.summary" || d.type === "reasoning.encrypted") {
      out.push({ ...(d as object), format } as ReasoningDetail);
    }
  }
  return out;
}

/* ───────────── efforts */

export const EFFORT_SCALE = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Clamps an effort to the nearest allowed value (ties go up). Unknown efforts pass through when nothing is allowed. */
export function clampEffort(effort: string, allowed: readonly string[] | undefined | null): string {
  if (!allowed || !allowed.length || allowed.includes(effort)) return effort;
  const idx = EFFORT_SCALE.indexOf(effort as (typeof EFFORT_SCALE)[number]);
  if (idx < 0) return allowed.includes("medium") ? "medium" : allowed[Math.floor(allowed.length / 2)];
  let best = allowed[0];
  let bestDist = Infinity;
  for (const a of allowed) {
    const j = EFFORT_SCALE.indexOf(a as (typeof EFFORT_SCALE)[number]);
    if (j < 0) continue;
    const dist = Math.abs(j - idx) - (j > idx ? 0.1 : 0);
    if (dist < bestDist) {
      bestDist = dist;
      best = a;
    }
  }
  return best;
}
