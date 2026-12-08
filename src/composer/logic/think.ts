// Think chip (pure): reads and writes the reasoning params of a ParamState from the model's ReasoningCaps.
// Storage model: ParamState.enabled decides what is sent ("Auto" = none of the reasoning keys enabled).
import type { ParamState, ReasoningCaps } from "../../core/types";

export type ThinkValue =
  | { kind: "auto" }
  | { kind: "off" }
  | { kind: "on" }
  | { kind: "effort"; effort: string }
  | { kind: "budget"; tokens: number };

export const K_ENABLED = "reasoning.enabled";
export const K_EFFORT = "reasoning.effort";
export const K_BUDGET = "reasoning.max_tokens";

export const DEFAULT_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"];

const EFFORT_LABEL: Record<string, string> = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
};
const EFFORT_SHORT: Record<string, string> = { minimal: "Min", medium: "Med", xhigh: "X-High" };

export function effortLabel(e: string, short = false): string {
  if (short && EFFORT_SHORT[e]) return EFFORT_SHORT[e];
  return EFFORT_LABEL[e] ?? e.charAt(0).toUpperCase() + e.slice(1);
}

export function readThink(p: ParamState): ThinkValue {
  const en = p.enabled ?? {};
  const v = p.values ?? {};
  if (en[K_BUDGET]) {
    const n = Number(v[K_BUDGET]);
    if (Number.isFinite(n)) return n <= 0 ? { kind: "off" } : { kind: "budget", tokens: n };
  }
  if (en[K_EFFORT]) {
    const e = String(v[K_EFFORT] ?? "");
    if (e === "none") return { kind: "off" };
    if (e) return { kind: "effort", effort: e };
  }
  if (en[K_ENABLED]) return v[K_ENABLED] === false ? { kind: "off" } : { kind: "on" };
  return { kind: "auto" };
}

/** Returns a new ParamState with exactly one reasoning control set (values of disabled keys are kept, §2.8). */
export function writeThink(p: ParamState, t: ThinkValue): ParamState {
  const enabled = { ...p.enabled, [K_ENABLED]: false, [K_EFFORT]: false, [K_BUDGET]: false };
  const values = { ...p.values };
  switch (t.kind) {
    case "auto":
      break;
    case "off":
      enabled[K_ENABLED] = true;
      values[K_ENABLED] = false;
      break;
    case "on":
      enabled[K_ENABLED] = true;
      values[K_ENABLED] = true;
      break;
    case "effort":
      enabled[K_EFFORT] = true;
      values[K_EFFORT] = t.effort;
      break;
    case "budget":
      enabled[K_BUDGET] = true;
      values[K_BUDGET] = Math.max(0, Math.round(t.tokens));
      break;
  }
  return { ...p, enabled, values };
}

export function sameThink(a: ThinkValue, b: ThinkValue): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind === "effort" && b.kind === "effort") return a.effort === b.effort;
  if (a.kind === "budget" && b.kind === "budget") return a.tokens === b.tokens;
  return true;
}

export interface ThinkOption {
  value: ThinkValue;
  label: string;
  hint?: string;
}

/** Budget presets inside the model's range. */
export function budgetPresets(budget: { min: number; max: number } | undefined): number[] {
  const min = Math.max(0, budget?.min ?? 1024);
  const max = Math.max(min, budget?.max ?? 32_000);
  const out = [1024, 4096, 8192, 16_384, 32_768].filter((n) => n >= min && n <= max);
  if (!out.length) out.push(min);
  return out;
}

/** Options from caps: Auto (not sent) / Off (if canDisable) / efforts / budgets / On (toggle). */
export function thinkOptions(caps: ReasoningCaps): ThinkOption[] {
  const out: ThinkOption[] = [{ value: { kind: "auto" }, label: "Auto", hint: "Not sent; the model decides" }];
  if (caps.canDisable) out.push({ value: { kind: "off" }, label: "Off", hint: "Don't think" });
  switch (caps.control) {
    case "effort":
    case "adaptive":
      for (const e of caps.efforts?.length ? caps.efforts : DEFAULT_EFFORTS) {
        if (e === "none") continue;
        out.push({ value: { kind: "effort", effort: e }, label: effortLabel(e) });
      }
      break;
    case "budget":
      for (const n of budgetPresets(caps.budget)) out.push({ value: { kind: "budget", tokens: n }, label: `${fmtK(n)} tokens` });
      break;
    case "toggle":
      out.push({ value: { kind: "on" }, label: "On" });
      break;
    case "fixed":
      break;
  }
  return out;
}

function fmtK(n: number): string {
  if (n >= 1000) {
    const k = n / 1024;
    return Number.isInteger(k) ? `${k}k` : `${Math.round(n / 1000)}k`;
  }
  return String(n);
}

/** Text after "Think · " on the chip. */
export function thinkChipLabel(t: ThinkValue, caps: ReasoningCaps): string {
  switch (t.kind) {
    case "auto":
      return caps.control === "fixed" ? "Always" : "Auto";
    case "off":
      return "Off";
    case "on":
      return "On";
    case "effort":
      return effortLabel(t.effort, true);
    case "budget":
      return fmtK(t.tokens);
  }
}
