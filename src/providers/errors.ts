// Error normalisation shared by all dialects (providers.md §5.4). P17's adapters may reuse these helpers.
import { ProviderError, type ProviderErrorCode } from "./types";
import { asNumber, asRecord, asString, headerMap, retryAfterMs } from "./util";

const CONTEXT_RE =
  /context[ _-]?(length|window)|maximum context|context_length_exceeded|too many tokens|prompt is too long|input is too long|reduce the length|exceeds? the (model'?s? )?(maximum|max)|token limit|max_tokens.*(exceed|too large)|string_above_max_length|request too large/i;
const CREDITS_RE = /insufficient[ _-]?(credits?|balance|funds|quota)|credit balance is too low|out of credits|requires more credits|payment required|billing|quota exceeded|exceeded your current quota/i;
const FILTER_RE = /content[ _-]?(filter|policy|management)|moderation|flagged|safety|blocked|refus/i;
const OVERLOAD_RE = /overloaded|over capacity|capacity|temporarily unavailable|service unavailable/i;
const AUTH_RE = /invalid[ _-]?(api[ _-]?)?key|incorrect api key|unauthori[sz]ed|authentication|no auth credentials|api key not valid|permission denied|forbidden/i;

/** Maps a provider code/type string (OpenAI, Anthropic, Gemini, OpenRouter) to our code. */
function codeFromString(s: string | undefined): ProviderErrorCode | null {
  if (!s) return null;
  const c = s.toLowerCase();
  if (c === "overloaded_error" || c === "overloaded" || c === "unavailable") return "overloaded";
  if (c === "rate_limit_error" || c === "rate_limit_exceeded" || c === "rate_limit" || c === "resource_exhausted" || c === "too_many_requests") return "rate_limit";
  if (c === "insufficient_quota" || c === "insufficient_credits" || c === "billing_error" || c === "payment_required") return "insufficient_credits";
  if (c === "context_length_exceeded" || c === "string_above_max_length") return "context_length";
  if (c === "authentication_error" || c === "invalid_api_key" || c === "permission_error" || c === "unauthenticated" || c === "permission_denied") return "auth";
  if (c === "not_found_error" || c === "model_not_found" || c === "not_found") return "not_found";
  if (c === "content_filter" || c === "content_policy_violation") return "content_filter";
  if (c === "invalid_request_error" || c === "invalid_argument" || c === "invalid_request" || c === "bad_request") return "invalid_request";
  if (c === "api_error" || c === "server_error" || c === "internal" || c === "internal_error") return "server";
  if (c === "timeout" || c === "deadline_exceeded") return "timeout";
  return null;
}

function codeFromStatus(status: number | null): ProviderErrorCode {
  if (status === null) return "unknown";
  if (status === 401 || status === 403) return "auth";
  if (status === 402) return "insufficient_credits";
  if (status === 404) return "not_found";
  if (status === 408) return "timeout";
  if (status === 413) return "context_length";
  if (status === 429) return "rate_limit";
  if (status === 529 || status === 503) return "overloaded";
  if (status >= 500) return "server";
  if (status >= 400) return "invalid_request";
  return "unknown";
}

const RETRYABLE: ReadonlySet<ProviderErrorCode> = new Set(["rate_limit", "overloaded", "server", "timeout", "network"]);

export function isRetryableCode(code: ProviderErrorCode): boolean {
  return RETRYABLE.has(code);
}

/** Refines a code with message heuristics (context length, credits, content filter). */
function refine(code: ProviderErrorCode, message: string, status: number | null): ProviderErrorCode {
  if (CONTEXT_RE.test(message) && (code === "invalid_request" || code === "unknown" || code === "server")) return "context_length";
  if (code === "rate_limit") {
    if (/insufficient[ _-]?(credits?|quota|balance|funds)|credit balance/i.test(message)) return "insufficient_credits";
  } else if (CREDITS_RE.test(message) && code !== "auth" && code !== "context_length" && code !== "not_found") return "insufficient_credits";
  if (code === "auth" && status === 403 && FILTER_RE.test(message) && !AUTH_RE.test(message)) return "content_filter";
  if ((code === "invalid_request" || code === "unknown") && FILTER_RE.test(message) && /flagged|moderation|content[ _-]?(filter|policy)|safety/i.test(message)) return "content_filter";
  if (code === "server" && OVERLOAD_RE.test(message)) return "overloaded";
  if (code === "unknown" && AUTH_RE.test(message)) return "auth";
  return code;
}

/**
 * Normalises an error object from a body or a mid-stream `error` event.
 * Accepts `{error:{…}}` or the inner object; OpenRouter `{code, message, metadata}`, OpenAI `{type, code, message}`,
 * Anthropic `{type:"error", error:{type, message}}`, Gemini `{error:{code, status, message}}`.
 */
export function errorFromObject(obj: unknown, status: number | null, headers: Record<string, string> = {}): ProviderError {
  const outer = asRecord(obj) ?? {};
  const e = asRecord(outer.error) ?? outer;
  const rawMsg = asString(e.message) ?? asString(outer.message) ?? (typeof outer.error === "string" ? outer.error : undefined);
  const numericCode = asNumber(e.code);
  const strCode = asString(e.code) ?? asString(e.type) ?? asString(e.status);
  const effStatus = status ?? (numericCode && numericCode >= 400 && numericCode < 600 ? numericCode : null);

  let message = rawMsg ?? (effStatus ? `HTTP ${effStatus}` : "The provider returned an error");
  const tag = strCode && !/^\d+$/.test(strCode) && strCode !== "error" ? strCode : numericCode ? String(numericCode) : "";
  if (tag && !message.includes(tag)) message = `[${tag}] ${message}`;
  const meta = asRecord(e.metadata);
  if (meta) {
    const raw = meta.raw ?? meta;
    const extra = typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
    if (extra && extra !== "{}" && !message.includes(extra)) message += `\n\n${extra.slice(0, 4000)}`;
    const pn = asString(meta.provider_name);
    if (pn && !message.includes(pn)) message += `\n(provider: ${pn})`;
  }

  let code = codeFromString(strCode) ?? codeFromStatus(effStatus);
  code = refine(code, `${message} ${strCode ?? ""}`, effStatus);
  const retryable = isRetryableCode(code);
  return new ProviderError(message, effStatus, code, retryable, retryable ? retryAfterMs(headers) : null, obj);
}

/** Normalises a non-2xx HTTP response (body as text). */
export function errorFromHttp(status: number, body: string, headers: Record<string, string> | [string, string][] = {}): ProviderError {
  const h = Array.isArray(headers) ? headerMap(headers) : headerMap(headers);
  const text = (body ?? "").trim();
  let parsed: unknown;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      parsed = JSON.parse(text);
      if (Array.isArray(parsed)) parsed = parsed[0];
    } catch {
      parsed = undefined;
    }
  }
  if (parsed && typeof parsed === "object") {
    const err = errorFromObject(parsed, status, h);
    if (err.retryAfterMs === null && err.retryable) err.retryAfterMs = retryAfterMs(h);
    return err;
  }
  let message = `HTTP ${status}`;
  const snippet = text.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 600);
  if (snippet) message += `: ${snippet}`;
  const code = refine(codeFromStatus(status), message, status);
  const retryable = isRetryableCode(code);
  return new ProviderError(message, status, code, retryable, retryable ? retryAfterMs(h) : null, text || undefined);
}

/** Transport-level failure (no HTTP status). */
export function networkError(message: string, raw?: unknown): ProviderError {
  const timeout = /no data from the server|timed? ?out|timeout/i.test(message);
  return new ProviderError(message || "Network error", null, timeout ? "timeout" : "network", true, null, raw);
}

export function toProviderError(e: unknown): ProviderError {
  if (e instanceof ProviderError) return e;
  if (e instanceof Error) return new ProviderError(e.message, null, "unknown", false, null, e);
  return new ProviderError(String(e), null, "unknown", false, null, e);
}
