// Pure helpers for Settings ▸ Providers (§3.5 item 6, providers.md §9.1): badges, status, ordering, form parsing.
import type { ProviderConfig } from "../../core/types";
import { isLoopbackUrl, isUnencryptedUrl, originOf } from "../../providers/util";
import type { ProviderStatus } from "../../providers/types";

export interface ProviderBadge {
  id: "not-protected" | "unencrypted" | "local";
  label: string;
  tone: "warn" | "neutral";
  title: string;
}

/**
 * Card badges. "Not protected" when the key lives in the plaintext file fallback; "Unencrypted" when the base URL is
 * http: to a host that is not loopback (localhost, 127.0.0.0/8, ::1); "Local" for local servers.
 */
export function providerBadges(o: { baseUrl: string; backend: "credential-manager" | "file" | null; local?: boolean }): ProviderBadge[] {
  const out: ProviderBadge[] = [];
  if (o.backend === "file")
    out.push({
      id: "not-protected",
      label: "Not protected",
      tone: "warn",
      title: "Windows Credential Manager was unavailable, so this key is stored in a plain file in the app's config folder.",
    });
  if (o.baseUrl && isUnencryptedUrl(o.baseUrl))
    out.push({
      id: "unencrypted",
      label: "Unencrypted",
      tone: "warn",
      title: "Requests (including your key) travel over plain http to another computer. Use https if the server supports it.",
    });
  if (o.local) out.push({ id: "local", label: "Local", tone: "neutral", title: "Runs on this PC; usage costs $0." });
  return out;
}

export type ProviderHealth = "disabled" | "loading" | "ok" | "no-key" | "error" | "offline";

/** status dot meaning for a card */
export function providerHealth(o: {
  enabled: boolean;
  local: boolean;
  keyOptional: boolean;
  hasKey: boolean | null;
  status: ProviderStatus | undefined;
}): ProviderHealth {
  if (!o.enabled) return "disabled";
  if (o.local && o.status?.online === false) return "offline";
  if (!o.local && !o.keyOptional && o.hasKey === false) return "no-key";
  if (o.status?.error) return "error";
  if (o.status?.loading && !o.status.count) return "loading";
  return "ok";
}

export const HEALTH_LABEL: Record<ProviderHealth, string> = {
  disabled: "Disabled",
  loading: "Loading models…",
  ok: "Connected",
  "no-key": "No key",
  error: "Error",
  offline: "Not running",
};

/** StatusDot mapping (distinct shapes, never colour only) */
export function healthDot(h: ProviderHealth): "ok" | "idle" | "error" | "running" | "needs-you" {
  switch (h) {
    case "ok":
      return "ok";
    case "loading":
      return "running";
    case "error":
      return "error";
    case "no-key":
      return "needs-you";
    default:
      return "idle";
  }
}

/** Card order (providers.md §9.1): connected first, then local servers, then the rest; stable by label within a group. */
export function providerRank(o: { enabled: boolean; local: boolean; connected: boolean }): number {
  if (o.enabled && o.connected && !o.local) return 0;
  if (o.local) return 1;
  if (o.enabled) return 2;
  return 3;
}

export function sortProviders<T extends { cfg: ProviderConfig; rank: number }>(cards: readonly T[]): T[] {
  return [...cards].sort((a, b) => a.rank - b.rank || a.cfg.label.localeCompare(b.cfg.label));
}

/** cfg.baseUrl ?? def default, without trailing slashes */
export function effectiveBaseUrl(cfg: Pick<ProviderConfig, "baseUrl">, defaultBaseUrl: string): string {
  return (cfg.baseUrl?.trim() || defaultBaseUrl || "").replace(/\/+$/, "");
}

/** Validates a base URL typed in the Advanced sheet. "" = use the default. */
export function validateBaseUrl(url: string, required: boolean): string | null {
  const u = url.trim();
  if (!u) return required ? "Enter the server's base URL, e.g. http://localhost:8000/v1" : null;
  let parsed: URL;
  try {
    parsed = new URL(u);
  } catch {
    return "Not a valid URL. Include http:// or https://";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "Only http:// and https:// URLs are supported.";
  if (parsed.username || parsed.password) return "Don't put credentials in the URL; use the key field instead.";
  return null;
}

/**
 * Whether saving a new base URL must move the stored key first (secret_rebind with its native confirm).
 * Only when a key is stored and the origin actually changes.
 */
export function needsRebind(oldUrl: string, newUrl: string, keyPresent: boolean): boolean {
  if (!keyPresent) return false;
  const a = originOf(oldUrl);
  const b = originOf(newUrl);
  return !!b && a !== b;
}

/** "cancelled" result of rebindKey (the user declined the native dialog) */
export function isCancelled(error: string | undefined): boolean {
  return !!error && /cancel/i.test(error);
}

/** Parses the headers JSON editor. Values must be strings (numbers/booleans are converted). */
export function parseHeadersJson(text: string): { ok: true; value: Record<string, string> } | { ok: false; error: string } {
  const t = text.trim();
  if (!t) return { ok: true, value: {} };
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Invalid JSON" };
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: "Must be a JSON object like { \"X-Header\": \"value\" }" };
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const name = k.trim();
    if (!name) continue;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) return { ok: false, error: `"${name}" is not a valid header name` };
    if (val === null || typeof val === "object") return { ok: false, error: `The value of "${name}" must be text` };
    out[name] = String(val);
  }
  return { ok: true, value: out };
}

/** header names that must not be set by hand (the key is injected in Rust; these are stripped anyway) */
export function forbiddenHeaders(h: Record<string, string>): string[] {
  const bad = new Set(["authorization", "x-api-key", "x-goog-api-key", "api-key", "cookie", "host", "content-length"]);
  return Object.keys(h).filter((k) => bad.has(k.toLowerCase()));
}

/** manual model list editor: one id per line, trimmed, deduplicated */
export function parseLines(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const v = raw.trim();
    if (v && !out.includes(v)) out.push(v);
  }
  return out;
}

export function isLoopbackBase(url: string): boolean {
  return isLoopbackUrl(url);
}
