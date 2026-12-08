// ErrorRow mapping by errorCode (pure; §2.4 error table).

export type ErrorAction =
  | "retry"
  | "cancel"
  | "switch-model"
  | "add-credits"
  | "compact-retry"
  | "provider-settings"
  | "usage-settings"
  | "continue"
  | "view-raw";

export interface ErrorContext {
  /** ChatMessage.errorCode */
  code?: string;
  /** ChatMessage.error (provider message) */
  message?: string;
  /** provider label, e.g. "OpenRouter", "Ollama" */
  provider: string;
  /** the provider is a local server (Ollama, LM Studio, local custom URL) */
  local: boolean;
  /** base URL shown for local servers */
  url?: string;
  /** navigator.onLine combined with the last network error (uiStore.online) */
  online: boolean;
  /** a debug record exists (View raw) */
  hasDebug: boolean;
  /** live retry countdown (seconds) while the provider layer retries a rate limit */
  retryInSeconds?: number | null;
  /** a "billing" / key URL exists for Add credits ↗ */
  hasBillingUrl?: boolean;
}

export interface ErrorRowModel {
  tone: "danger" | "warn" | "neutral";
  text: string;
  actions: ErrorAction[];
}

const isStopped = (code: string | undefined, message: string | undefined) =>
  code === "stopped" || code === "aborted" || code === "cancelled" || (!code && !!message && /^(stopped|cancelled|aborted)\.?$/i.test(message.trim()));

export function errorRowModel(ctx: ErrorContext): ErrorRowModel {
  const p = ctx.provider || "The provider";
  const msg = (ctx.message ?? "").trim();
  const code = ctx.code;
  if (isStopped(code, msg)) return { tone: "neutral", text: "Stopped.", actions: ["continue", "retry"] };
  switch (code) {
    case "rate_limit":
      if (ctx.retryInSeconds !== undefined && ctx.retryInSeconds !== null && ctx.retryInSeconds >= 0)
        return { tone: "warn", text: `Rate limited by ${p}. Retrying in ${Math.ceil(ctx.retryInSeconds)}s`, actions: ["cancel", "switch-model"] };
      return { tone: "warn", text: `Rate limited by ${p}.`, actions: ["retry", "switch-model"] };
    case "overloaded":
      return { tone: "warn", text: `${p} is overloaded right now.`, actions: ["retry", "switch-model"] };
    case "insufficient_credits":
      return { tone: "danger", text: `Out of credits on ${p}.`, actions: ctx.hasBillingUrl === false ? ["switch-model"] : ["add-credits", "switch-model"] };
    case "context_length":
      return { tone: "danger", text: "This chat is longer than the model's context.", actions: ["compact-retry", "switch-model"] };
    case "auth":
      return { tone: "danger", text: `${p} rejected the key.`, actions: ["provider-settings"] };
    case "no_key":
      return { tone: "danger", text: `${p} has no API key yet.`, actions: ["provider-settings"] };
    case "content_filter":
      return { tone: "danger", text: "The provider blocked this response.", actions: ["retry", "switch-model"] };
    case "network":
    case "timeout":
      if (ctx.local) return { tone: "danger", text: `${p} isn't running at ${ctx.url || "its address"}.`, actions: ["retry", "provider-settings"] };
      if (!ctx.online) return { tone: "danger", text: "You're offline.", actions: ["retry"] };
      if (code === "timeout") return { tone: "danger", text: `${p} took too long to respond.`, actions: ["retry", "switch-model"] };
      return { tone: "danger", text: `Can't reach ${p}. Check your connection.`, actions: ["retry"] };
    case "stream_dropped":
      return { tone: "warn", text: "The reply was cut off.", actions: ["continue", "retry"] };
    case "interrupted":
      return { tone: "warn", text: "Interrupted when RouterChat closed.", actions: ["continue", "retry"] };
    case "budget":
      return { tone: "warn", text: msg || "Your spending limit was reached.", actions: ["usage-settings"] };
    case "not_found":
    case "no_model":
      return { tone: "danger", text: msg || "This model isn't available.", actions: ["switch-model", "retry"] };
    default: {
      const actions: ErrorAction[] = ["retry", "switch-model"];
      if (ctx.hasDebug) actions.push("view-raw");
      return { tone: "danger", text: msg || "Something went wrong.", actions };
    }
  }
}

/** Seconds left in a provider status line like "Rate limited · retrying in 12s"; null when none. */
export function retrySecondsFromStatus(status: string | undefined): number | null {
  if (!status) return null;
  const m = /retrying in\s+(\d+(?:\.\d+)?)\s*s/i.exec(status);
  return m ? Number(m[1]) : null;
}

export const ACTION_LABELS: Record<ErrorAction, string> = {
  retry: "Retry",
  cancel: "Cancel",
  "switch-model": "Switch model…",
  "add-credits": "Add credits ↗",
  "compact-retry": "Compact and retry",
  "provider-settings": "Provider settings",
  "usage-settings": "Usage settings",
  continue: "Continue",
  "view-raw": "View raw",
};
