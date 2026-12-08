// ProviderContext factory: JSON requests to a provider through the Rust proxy with origin-bound auth.
import type { ProviderConfig } from "../core/types";
import { errorFromHttp } from "./errors";
import type { ProviderDefImpl } from "./defs";
import { applyAuth } from "./keys";
import { baseUrlOf } from "./lookup";
import { reportOnline } from "./runtime";
import { fetchRaw } from "./transport";
import { ProviderError, type ProviderContext, type WireRequest } from "./types";
import { isLoopbackUrl, joinUrl } from "./util";

/** Is this provider instance reached over the internet (affects the offline indicator)? */
export function isCloud(cfg: ProviderConfig, def: ProviderDefImpl): boolean {
  if (def.local) return false;
  return !isLoopbackUrl(baseUrlOf(cfg, def));
}

/** Records reachability for cloud providers after a request outcome. */
export function noteOutcome(cfg: ProviderConfig, def: ProviderDefImpl, err: unknown | null): void {
  if (!isCloud(cfg, def)) return;
  if (err === null) reportOnline(true);
  else if (err instanceof ProviderError && (err.code === "network" || err.code === "timeout") && err.status === null) reportOnline(false);
  else if (err instanceof ProviderError && err.status !== null) reportOnline(true);
}

/** Request headers every call to this provider carries (static + user extras). Never contains the key. */
export function baseHeaders(cfg: ProviderConfig, def: ProviderDefImpl): Record<string, string> {
  return { ...(def.staticHeaders ?? {}), ...(cfg.headers ?? {}) };
}

export interface ContextOptions {
  /** send without auth (public endpoints, enrichment-only catalog fetch) */
  noAuth?: boolean;
}

export function makeContext(cfg: ProviderConfig, def: ProviderDefImpl, opts: ContextOptions = {}): ProviderContext {
  const baseUrl = baseUrlOf(cfg, def);
  const ctx: ProviderContext = {
    cfg,
    def,
    baseUrl,
    async fetchJson<T>(path: string, init: { method?: "GET" | "POST"; body?: unknown; headers?: Record<string, string>; timeoutMs?: number } = {}): Promise<T> {
      if (!baseUrl) throw new ProviderError(`${cfg.label}: set a base URL first.`, null, "invalid_request", false, null);
      const method = init.method ?? (init.body !== undefined ? "POST" : "GET");
      const headers: Record<string, string> = { Accept: "application/json", ...baseHeaders(cfg, def), ...(init.headers ?? {}) };
      let body: string | undefined;
      if (init.body !== undefined) {
        body = typeof init.body === "string" ? init.body : JSON.stringify(init.body);
        headers["Content-Type"] = headers["Content-Type"] ?? "application/json";
      }
      let wire: WireRequest = {
        url: joinUrl(baseUrl, path),
        method,
        headers,
        body,
        framing: "none",
        auth: opts.noAuth ? null : { providerId: cfg.id, style: def.auth },
        debugBody: init.body ?? null,
      };
      wire = applyAuth(wire, cfg, def);
      let res;
      try {
        res = await fetchRaw(wire, { timeoutMs: init.timeoutMs ?? 30_000 });
      } catch (e) {
        noteOutcome(cfg, def, e);
        throw e;
      }
      if (res.status < 200 || res.status >= 300) {
        const err = errorFromHttp(res.status, res.body, res.headers);
        noteOutcome(cfg, def, err);
        throw err;
      }
      noteOutcome(cfg, def, null);
      if (!res.body.trim()) return undefined as T;
      try {
        return JSON.parse(res.body) as T;
      } catch {
        throw new ProviderError(`${cfg.label} returned invalid JSON from ${path}`, res.status, "server", false, null, res.body.slice(0, 2000));
      }
    },
  };
  return ctx;
}
