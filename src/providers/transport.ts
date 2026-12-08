// TS side of the Rust net proxy (providers.md §6.4, SPEC §4.8). All provider HTTP goes through here.
import { Channel, invoke } from "@tauri-apps/api/core";
import type { AuthStyle, ProviderId } from "../core/types";
import { errorFromHttp, networkError } from "./errors";
import { ProviderError, type DialectAdapter, type WireRequest } from "./types";
import { abortError, headerMap } from "./util";

/* ───────────── Rust mirrors (net module, P04) */
export type NetFraming = "sse" | "sse-lines" | "ndjson" | "none";

export interface NetRequest {
  id: number;
  method: "GET" | "POST";
  url: string;
  headers: [string, string][];
  body?: string;
  bodyBase64?: string;
  auth?: { providerId: ProviderId; style: AuthStyle } | null;
  framing: NetFraming;
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
  responseType?: "text" | "base64";
}

export interface SseEvent {
  event?: string;
  data: string;
}

/** Field names are accepted in camelCase and snake_case (Rust enum variant fields). */
export type NetEvent =
  | { t: "open"; status: number; headers: [string, string][] }
  | { t: "events"; events: SseEvent[] }
  | { t: "comment"; text: string }
  | { t: "error"; status?: number | null; message: string; body?: string | null; retryAfterMs?: number | null; retry_after_ms?: number | null }
  | { t: "cancelled" }
  | { t: "end"; bytes: number };

export interface NetResponse {
  status: number;
  headers: [string, string][];
  body: string;
  bodyBase64?: string | null;
}

/** Pluggable backend (Tauri in the app; fakes in tests). */
export interface NetBackend {
  /** resolves when the Rust command returns (terminal event normally already sent) */
  stream(req: NetRequest, onEvent: (ev: NetEvent) => void): Promise<void>;
  fetch(req: NetRequest): Promise<NetResponse>;
  cancel(id: number): Promise<boolean>;
  probe(urls: string[]): Promise<boolean[]>;
}

export const tauriBackend: NetBackend = {
  stream(req, onEvent) {
    const ch = new Channel<NetEvent>();
    ch.onmessage = onEvent;
    return invoke<void>("net_stream", { req, onEvent: ch });
  },
  async fetch(req) {
    const r = await invoke<NetResponse & { body_base64?: string | null }>("net_fetch", { req });
    return { status: r.status, headers: r.headers ?? [], body: r.body ?? "", bodyBase64: r.bodyBase64 ?? r.body_base64 ?? null };
  },
  cancel(id) {
    return invoke<boolean>("net_cancel", { id });
  },
  probe(urls) {
    return invoke<boolean[]>("net_probe", { urls });
  },
};

let backend: NetBackend = tauriBackend;

/** Test hook / alternative transports. Returns the previous backend. */
export function setNetBackend(b: NetBackend): NetBackend {
  const prev = backend;
  backend = b;
  return prev;
}

export function getNetBackend(): NetBackend {
  return backend;
}

// ids are unique across windows (quick ask runs in its own webview with its own counter)
const ID_BASE = Math.floor(Math.random() * 2 ** 30) * 2 ** 20;
let counter = 0;
export function nextRequestId(): number {
  counter = (counter + 1) % 2 ** 20;
  return ID_BASE + counter;
}

function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export function toNetRequest(w: WireRequest, id: number, extra: Partial<NetRequest> = {}): NetRequest {
  const req: NetRequest = {
    id,
    method: w.method,
    url: w.url,
    headers: Object.entries(w.headers),
    framing: w.framing,
    auth: w.auth,
    ...extra,
  };
  if (w.body !== undefined) req.body = w.body;
  if (w.bodyBase64 !== undefined) req.bodyBase64 = w.bodyBase64;
  return req;
}

export interface NetEvents {
  onOpen?(status: number, headers: Record<string, string>): void;
  onEvents(evs: SseEvent[]): void;
  onComment?(text: string): void;
}

export interface StreamOptions {
  idleTimeoutMs?: number;
  connectTimeoutMs?: number;
}

/**
 * Streams a WireRequest. Resolves on End with the response status/headers; rejects with ProviderError on Error,
 * DOMException("AbortError") on abort, or with the exception thrown by a handler (the stream is then cancelled).
 * Settles on the terminal Channel message, not on the invoke promise.
 */
export function streamHttp(
  w: WireRequest,
  signal: AbortSignal,
  h: NetEvents,
  parseError: DialectAdapter["parseError"],
  opts: StreamOptions = {},
): Promise<{ status: number; headers: Record<string, string> }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const id = nextRequestId();
    let settled = false;
    let stored: unknown = null;
    let status = 0;
    let headers: Record<string, string> = {};
    const timers: ReturnType<typeof setTimeout>[] = [];

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      for (const t of timers) clearTimeout(t);
      fn();
    };
    const cancel = () => {
      backend.cancel(id).catch(() => undefined);
    };
    const onAbort = () => {
      cancel();
      // Rust answers with Cancelled; guard against a lost terminal message
      timers.push(setTimeout(() => finish(() => reject(abortError())), 3000));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    const fail = (e: unknown) => {
      if (stored === null) stored = e;
      cancel();
    };

    const onEvent = (ev: NetEvent) => {
      if (settled) return;
      switch (ev.t) {
        case "open":
          status = ev.status;
          headers = headerMap(ev.headers);
          try {
            h.onOpen?.(status, headers);
          } catch (e) {
            fail(e);
          }
          return;
        case "events":
          if (stored !== null) return;
          try {
            h.onEvents(ev.events);
          } catch (e) {
            fail(e);
          }
          return;
        case "comment":
          if (stored !== null) return;
          try {
            h.onComment?.(ev.text);
          } catch {
            /* status lines are cosmetic */
          }
          return;
        case "error": {
          if (stored !== null) return finish(() => reject(stored));
          if (signal.aborted) return finish(() => reject(abortError()));
          const ra = ev.retryAfterMs ?? ev.retry_after_ms ?? null;
          let err: ProviderError;
          if (typeof ev.status === "number") {
            err = parseError(ev.status, ev.body ?? "", headers);
          } else {
            err = networkError(ev.message);
          }
          if (err.retryable && err.retryAfterMs === null && typeof ra === "number") err.retryAfterMs = ra;
          return finish(() => reject(err));
        }
        case "cancelled":
          return finish(() => reject(stored ?? abortError()));
        case "end":
          return finish(() => (stored !== null ? reject(stored) : resolve({ status, headers })));
      }
    };

    const req = toNetRequest(w, id, { idleTimeoutMs: opts.idleTimeoutMs, connectTimeoutMs: opts.connectTimeoutMs });
    backend.stream(req, onEvent).then(
      () => {
        // the terminal Channel message may still be in flight
        timers.push(setTimeout(() => finish(() => reject(stored ?? (signal.aborted ? abortError() : networkError("The stream ended without a final event.")))), 10_000));
      },
      (e) => finish(() => reject(stored ?? (signal.aborted ? abortError() : networkError(errText(e), e)))),
    );
  });
}

export interface FetchOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  responseType?: "text" | "base64";
}

export interface FetchResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyBase64?: string;
}

/** Buffered request through net_fetch. Never throws for HTTP status codes; throws ProviderError("network") on transport failure. */
export async function fetchRaw(w: WireRequest, opts: FetchOptions = {}): Promise<FetchResult> {
  if (opts.signal?.aborted) throw abortError();
  const id = nextRequestId();
  const req = toNetRequest({ ...w, framing: "none" }, id, {
    responseType: opts.responseType,
    idleTimeoutMs: opts.timeoutMs,
    connectTimeoutMs: opts.timeoutMs ? Math.min(opts.timeoutMs, 15_000) : undefined,
  });
  const call = backend.fetch(req).then(
    (r) => ({ status: r.status, headers: headerMap(r.headers), body: r.body ?? "", bodyBase64: r.bodyBase64 ?? undefined }),
    (e) => {
      throw networkError(errText(e), e);
    },
  );
  const racers: Promise<FetchResult>[] = [call];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  if (opts.timeoutMs) {
    racers.push(
      new Promise<FetchResult>((_, reject) => {
        timer = setTimeout(() => reject(new ProviderError(`No response within ${Math.round(opts.timeoutMs! / 1000)}s`, null, "timeout", true, null)), opts.timeoutMs! + 1000);
      }),
    );
  }
  if (opts.signal) {
    const signal = opts.signal;
    racers.push(
      new Promise<FetchResult>((_, reject) => {
        onAbort = () => reject(abortError());
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }
  try {
    return await Promise.race(racers);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** Buffered request; throws ProviderError for non-2xx (via `parseError`, default errorFromHttp). */
export async function fetchHttp(
  w: WireRequest,
  opts: FetchOptions & { parseError?: DialectAdapter["parseError"] } = {},
): Promise<FetchResult> {
  const r = await fetchRaw(w, opts);
  if (r.status < 200 || r.status >= 300) throw (opts.parseError ?? errorFromHttp)(r.status, r.body, r.headers);
  return r;
}

export async function probeUrls(urls: string[]): Promise<boolean[]> {
  if (!urls.length) return [];
  try {
    const r = await backend.probe(urls);
    return urls.map((_, i) => r?.[i] === true);
  } catch {
    return urls.map(() => false);
  }
}
