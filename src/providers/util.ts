// Small shared helpers for the provider layer (no state).

/** "https://api.example.com:8443/v1/" → "https://api.example.com:8443" (lowercase host, default port dropped, IDN → punycode). */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/** Removes trailing slashes. */
export function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

/** Joins a base URL and a path ("/models"). Absolute paths (http/https) are returned unchanged. */
export function joinUrl(base: string, path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  if (!path) return trimSlash(base);
  return trimSlash(base) + (path.startsWith("/") ? path : "/" + path);
}

/** localhost, 127.0.0.0/8, ::1 (and *.localhost). */
export function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** True for http: URLs to non-loopback hosts (the "Unencrypted" badge). */
export function isUnencryptedUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" && !isLoopbackHost(u.hostname);
  } catch {
    return false;
  }
}

/** Deep copy for debug views: data: URLs and long base64 strings are truncated. */
export function redactForDebug<T>(value: T): T {
  if (value === undefined) return value;
  return JSON.parse(
    JSON.stringify(value, (_k, v: unknown) => {
      if (typeof v === "string" && v.length > 200) {
        if (v.startsWith("data:")) return v.slice(0, 60) + `…[${v.length} chars]`;
        if (v.length > 4000 && /^[A-Za-z0-9+/=\r\n]+$/.test(v.slice(0, 400))) return v.slice(0, 40) + `…[${v.length} chars base64]`;
      }
      return v;
    }),
  ) as T;
}

export function abortError(): DOMException {
  return new DOMException("The operation was aborted.", "AbortError");
}

export function isAbortError(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { name?: string }).name === "AbortError";
}

/** setTimeout promise that rejects with AbortError when the signal fires. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** "1m30s", "2.5s", "120ms", "6m0s", "1h" → ms. Plain numbers are seconds. null when unparseable. */
export function parseDuration(s: string | undefined | null): number | null {
  if (!s) return null;
  const t = s.trim();
  if (/^\d+(\.\d+)?$/.test(t)) return Math.round(parseFloat(t) * 1000);
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let total = 0;
  let matched = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(t))) {
    matched = true;
    const n = parseFloat(m[1]);
    total += m[2] === "ms" ? n : m[2] === "s" ? n * 1000 : m[2] === "m" ? n * 60_000 : n * 3_600_000;
  }
  return matched ? Math.round(total) : null;
}

/** Lowercased header map from a list of pairs or a record. */
export function headerMap(h: [string, string][] | Record<string, string> | undefined | null): Record<string, string> {
  const out: Record<string, string> = {};
  if (!h) return out;
  const entries = Array.isArray(h) ? h : Object.entries(h);
  for (const [k, v] of entries) {
    const key = k.toLowerCase();
    out[key] = out[key] !== undefined ? `${out[key]}, ${v}` : v;
  }
  return out;
}

/** retry-after-ms / retry-after (seconds or HTTP date) → ms. */
export function retryAfterMs(headers: Record<string, string>, now = Date.now()): number | null {
  const ms = headers["retry-after-ms"];
  if (ms && /^\d+(\.\d+)?$/.test(ms.trim())) return Math.round(parseFloat(ms));
  const ra = headers["retry-after"];
  if (!ra) return null;
  if (/^\d+(\.\d+)?$/.test(ra.trim())) return Math.round(parseFloat(ra) * 1000);
  const d = Date.parse(ra);
  return Number.isFinite(d) ? Math.max(0, d - now) : null;
}

/** Stable short string hash (FNV-1a 32-bit). */
export function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

export function asString(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

export function asNumber(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

export function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/** Mime type from a data: URL (or "" if not a data URL). */
export function dataUrlMime(url: string | undefined): string {
  const m = /^data:([^;,]+)/.exec(url ?? "");
  return m ? m[1].toLowerCase() : "";
}

/** Base64 payload of a data: URL. */
export function dataUrlBase64(url: string | undefined): string {
  const i = (url ?? "").indexOf(",");
  return i >= 0 ? (url as string).slice(i + 1) : "";
}
