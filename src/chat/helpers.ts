// Small non-React helpers shared by the chat rows (provider labels, model names, durations).
import type { ChatMessage, Conversation, ModelRef } from "../core/types";
import { shortModelName } from "../core/format";
import { isLoopbackUrl, providers } from "../providers";
import { settingsStore } from "../state/stores";

export interface ProviderLabel {
  id: string;
  label: string;
  local: boolean;
  url?: string;
  /** "Add credits ↗" / key page */
  billingUrl?: string;
}

const BILLING: Record<string, string> = {
  openrouter: "https://openrouter.ai/settings/credits",
  openai: "https://platform.openai.com/settings/organization/billing",
  anthropic: "https://console.anthropic.com/settings/billing",
  google: "https://aistudio.google.com/apikey",
  xai: "https://console.x.ai",
  groq: "https://console.groq.com/settings/billing",
  deepseek: "https://platform.deepseek.com/top_up",
  mistral: "https://console.mistral.ai/billing",
  together: "https://api.together.ai/settings/billing",
  fireworks: "https://fireworks.ai/account/billing",
  cerebras: "https://cloud.cerebras.ai",
};

function safeParseRef(ref: string | undefined): { providerId: string; modelId: string } {
  if (!ref) return { providerId: "openrouter", modelId: "" };
  try {
    return providers.parseModelRef(ref);
  } catch {
    const i = ref.indexOf(":");
    return i > 0 ? { providerId: ref.slice(0, i), modelId: ref.slice(i + 1) } : { providerId: "openrouter", modelId: ref };
  }
}

/** Label, locality and URLs of the provider that served (or will serve) a message. */
export function providerLabelFor(providerId: string | undefined, fallbackRef?: ModelRef): ProviderLabel {
  const id = providerId || safeParseRef(fallbackRef).providerId;
  const cfg = settingsStore.get().providers.find((p) => p.id === id);
  let def: ReturnType<typeof providers.getProviderDef> | undefined;
  try {
    def = cfg ? providers.getProviderDef(cfg.kind) : undefined;
  } catch {
    def = undefined;
  }
  const url = cfg?.baseUrl || def?.defaultBaseUrl;
  const local = !!def?.local || (!!url && isLoopbackUrl(url));
  const kind = cfg?.kind ?? id;
  return {
    id,
    label: cfg?.label || def?.label || id,
    local,
    url: url || undefined,
    billingUrl: BILLING[kind] ?? def?.keyUrl,
  };
}

export function providerOfMessage(m: ChatMessage, conv: Conversation | undefined): ProviderLabel {
  return providerLabelFor(m.stats?.providerId, m.stats?.ref ?? conv?.model);
}

/** Display name of a model ref (catalog name when known). */
export function modelName(ref: string | undefined): string {
  if (!ref) return "";
  let name: string | undefined;
  try {
    name = providers.getModel(ref)?.name;
  } catch {
    name = undefined;
  }
  return shortModelName(ref, name);
}

/** "4s", "1m 12s", "2h 3m" */
export function fmtDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

/** footer stats: model · tokens · $cost · tok/s */
export function statsParts(m: ChatMessage, fmtCost: (n?: number, e?: boolean) => string): string[] {
  const s = m.stats;
  if (!s) return [];
  const out: string[] = [];
  const name = s.ref ? modelName(s.ref) : s.model ? shortModelName(s.model) : "";
  if (name) out.push(name);
  if (s.provider && s.provider !== name && s.providerId === "openrouter") out.push(`via ${s.provider}`);
  if (s.promptTokens !== undefined || s.completionTokens !== undefined) {
    out.push(`${(s.promptTokens ?? 0).toLocaleString()} → ${(s.completionTokens ?? 0).toLocaleString()} tok`);
  }
  if (s.reasoningTokens) out.push(`${s.reasoningTokens.toLocaleString()} thinking`);
  if (s.cachedTokens) out.push(`${s.cachedTokens.toLocaleString()} cached`);
  if (s.cost !== undefined) out.push(fmtCost(s.cost, s.costEstimated));
  if (s.durationMs !== undefined && s.completionTokens) {
    const gen = s.durationMs - (s.ttftMs ?? 0);
    if (gen > 0) {
      const tps = s.completionTokens / (gen / 1000);
      if (Number.isFinite(tps)) out.push(`${tps.toFixed(0)} tok/s`);
    }
  }
  if (s.finishReason && s.finishReason !== "stop" && s.finishReason !== "tool_calls" && s.finishReason !== "end_turn")
    out.push(s.finishReason === "length" || s.finishReason === "max_tokens" ? "hit max tokens" : s.finishReason);
  return out;
}

/** Size label for streamed tool arguments ("12.4 KB"). */
export function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Folder of an absolute path ("C:\\a\\b.txt" → "C:\\a"). */
export function dirOf(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i <= 0 ? path : path.slice(0, i);
}
export function baseOf(path: string): string {
  const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"));
  return i === -1 ? path : path.slice(i + 1);
}
