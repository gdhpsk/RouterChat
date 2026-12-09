// Entry points the engine calls: runModel (streaming or not, with retries before the first delta),
// runUtility (titles, compaction, commit messages) and previewWire (raw request preview).
import type { ChatMessage, MessageStats, ModelRef } from "../core/types";
import "./registry"; // registers the built-in openai-chat adapter
import { buildChatRequest, dialectChain } from "./canonical";
import { getModel } from "./catalog";
import { makeContext, noteOutcome } from "./context";
import type { ProviderDefImpl } from "./defs";
import { getLoadedAdapter, isDialectRegistered, loadAdapter } from "./dialects";
import { toProviderError } from "./errors";
import { applyAuth } from "./keys";
import { resolveProvider, type ResolvedProvider } from "./lookup";
import { estimateCost } from "./pricing";
import { settings } from "./runtime";
import { fetchHttp, streamHttp } from "./transport";
import { ProviderError, type ChatRequest, type DialectAdapter, type ParserOut, type RunModelArgs, type RunModelResult, type WireRequest } from "./types";
import { abortError, asNumber, isAbortError, isLoopbackUrl, parseDuration, redactForDebug, sleep } from "./util";

export const MAX_RETRIES = 2;
const BACKOFF_MS = [1000, 4000];
/** retry-after beyond this is not waited for (the error is surfaced instead) */
const MAX_RETRY_WAIT_MS = 60_000;

function resolveOrThrow(providerId: string): ResolvedProvider {
  const r = resolveProvider(providerId);
  if (!r) throw new ProviderError(`Unknown provider "${providerId}". Add it in Settings ▸ Providers.`, null, "invalid_request", false, null);
  if (!r.baseUrl) throw new ProviderError(`${r.cfg.label}: set a base URL in Settings ▸ Providers.`, null, "invalid_request", false, null);
  return r;
}

function dialectUnavailable(): ProviderError {
  return new ProviderError("Dialect not available", null, "invalid_request", false, null);
}

/** Loads the adapter for the request's dialect, falling back along the def's dialect list. */
async function adapterFor(req: ChatRequest, def: ProviderDefImpl): Promise<{ adapter: DialectAdapter; req: ChatRequest }> {
  for (const d of dialectChain(def, req.dialect)) {
    if (!isDialectRegistered(d)) continue;
    try {
      const adapter = await loadAdapter(d);
      return { adapter, req: d === req.dialect ? req : { ...req, dialect: d } };
    } catch {
      /* try the next dialect */
    }
  }
  throw dialectUnavailable();
}

function adapterForSync(req: ChatRequest, def: ProviderDefImpl): { adapter: DialectAdapter; req: ChatRequest } {
  for (const d of dialectChain(def, req.dialect)) {
    if (!isDialectRegistered(d)) continue;
    const adapter = getLoadedAdapter(d);
    if (adapter) return { adapter, req: d === req.dialect ? req : { ...req, dialect: d } };
    loadAdapter(d).catch(() => undefined);
    throw new ProviderError(`The ${d} adapter is still loading. Try again in a moment.`, null, "unknown", true, 500);
  }
  throw dialectUnavailable();
}

function buildWire(adapter: DialectAdapter, req: ChatRequest, r: ResolvedProvider): WireRequest {
  const ctx = makeContext(r.cfg, r.def);
  let wire = adapter.buildRequest(req, ctx);
  if (r.def.finalize) wire = r.def.finalize(wire, req, ctx);
  return applyAuth(wire, r.cfg, r.def);
}

/** Wire request as the raw view shows it: auth shown as a placeholder, data URLs truncated. */
export function debugWire(wire: WireRequest, req: ChatRequest, label: string): Record<string, unknown> {
  const headers: Record<string, string> = { ...wire.headers };
  if (headers.Authorization) headers.Authorization = "<legacy key>";
  if (wire.auth) {
    const style = wire.auth.style;
    if (style.type === "bearer") headers.Authorization = "Bearer <from Credential Manager>";
    else if (style.type === "header") headers[style.name] = "<from Credential Manager>";
  }
  return {
    method: wire.method,
    url: wire.url,
    provider: label,
    providerId: req.providerId,
    dialect: req.dialect,
    headers,
    body: wire.debugBody,
    dropped: req.dropped.length ? req.dropped : undefined,
  };
}

/** Synchronous wire build for the "Preview next request" view. */
export function previewWire(request: ChatRequest): WireRequest {
  const r = resolveOrThrow(request.providerId);
  const { adapter, req } = adapterForSync(request, r.def);
  return buildWire(adapter, req, r);
}

/* ───────────── rate-limit headers */

function parseReset(v: string | undefined, now: number): number | undefined {
  if (!v) return undefined;
  const t = v.trim();
  if (/^\d{13}$/.test(t)) return Number(t);
  if (/^\d{10}$/.test(t)) return Number(t) * 1000;
  if (/\d{4}-\d{2}-\d{2}T/.test(t)) {
    const d = Date.parse(t);
    return Number.isFinite(d) ? d : undefined;
  }
  const ms = parseDuration(t);
  return ms === null ? undefined : now + ms;
}

export function rateLimitFrom(h: Record<string, string>, now = Date.now()): MessageStats["rateLimit"] | undefined {
  const remainingRequests = asNumber(h["x-ratelimit-remaining-requests"]) ?? asNumber(h["anthropic-ratelimit-requests-remaining"]) ?? asNumber(h["x-ratelimit-remaining"]);
  const remainingTokens = asNumber(h["x-ratelimit-remaining-tokens"]) ?? asNumber(h["anthropic-ratelimit-tokens-remaining"]);
  const resetAt = parseReset(h["x-ratelimit-reset-requests"] ?? h["anthropic-ratelimit-requests-reset"] ?? h["x-ratelimit-reset"], now);
  if (remainingRequests === undefined && remainingTokens === undefined && resetAt === undefined) return undefined;
  const out: NonNullable<MessageStats["rateLimit"]> = {};
  if (remainingRequests !== undefined) out.remainingRequests = remainingRequests;
  if (remainingTokens !== undefined) out.remainingTokens = remainingTokens;
  if (resetAt !== undefined) out.resetAt = resetAt;
  return out;
}

const KEEP_HEADERS = /^(x-request-id|request-id|x-ratelimit-|anthropic-ratelimit-|openai-processing-ms|x-groq-|cf-ray|retry-after)/;

/* ───────────── retries */

function retryLabel(e: ProviderError): string {
  switch (e.code) {
    case "rate_limit":
      return "Rate limited";
    case "overloaded":
      return "Provider overloaded";
    case "network":
    case "timeout":
      return "Connection problem";
    default:
      return "Server error";
  }
}

/** Waits `ms`, reporting "Rate limited · retrying in Ns" every second. */
async function waitWithCountdown(ms: number, e: ProviderError, signal: AbortSignal, onStatus?: (s: string) => void): Promise<void> {
  const label = retryLabel(e);
  const end = Date.now() + ms;
  for (;;) {
    const left = end - Date.now();
    if (left <= 0) break;
    onStatus?.(`${label} · retrying in ${Math.ceil(left / 1000)}s`);
    await sleep(Math.min(1000, left), signal);
  }
  onStatus?.(`${label} · retrying…`);
}

export function retryDelay(e: ProviderError, attempt: number): number | null {
  if (!e.retryable || attempt >= MAX_RETRIES) return null;
  const ms = e.retryAfterMs ?? BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
  return ms > MAX_RETRY_WAIT_MS ? null : Math.max(0, ms);
}

/* ───────────── runModel */

export async function runModel(a: RunModelArgs): Promise<RunModelResult> {
  if (a.signal.aborted) throw abortError();
  const r = resolveOrThrow(a.request.providerId);
  let reqIn = a.request;
  if (reqIn.params.decisionQuestions && r.cfg.kind === "openrouter" && reqIn.dialect === "openai-chat" && isDialectRegistered("decisions")) {
    reqIn = { ...reqIn, dialect: "decisions", stream: false };
  }
  const { adapter, req: initialReq } = await adapterFor(reqIn, r.def);
  let curReq = adapter.nonStreaming && initialReq.stream ? { ...initialReq, stream: false } : initialReq;
  let wire = buildWire(adapter, curReq, r);
  let debugRequest = debugWire(wire, curReq, r.cfg.label);
  const localTarget = !!r.def.local || isLoopbackUrl(wire.url);

  const stats: Partial<MessageStats> = {};
  const onMeta = (m: Partial<MessageStats>) => {
    Object.assign(stats, m);
    a.onMeta(m);
  };
  onMeta({ ref: curReq.ref, providerId: curReq.providerId, dialect: curReq.dialect, provider: r.cfg.label });

  let emitted = false;
  const dispatch = (outs: ParserOut[]) => {
    for (const o of outs) {
      if ("delta" in o) {
        emitted = true;
        a.onDelta(o.delta);
      } else if ("meta" in o) onMeta(o.meta);
      else if ("status" in o) a.onStatus?.(o.status);
    }
  };

  let response: unknown;
  for (;;) {
    let nextContinuation: ChatRequest | null = null;
    for (let attempt = 0; ; attempt++) {
      // Rebuild wire on every attempt so dialect self-healing overrides (e.g. Anthropic learnFromError) apply on retry.
      wire = buildWire(adapter, curReq, r);
      debugRequest = debugWire(wire, curReq, r.cfg.label);
      try {
        if (adapter.execute) {
          response = await adapter.execute(curReq, makeContext(r.cfg, r.def), wire, {
            signal: a.signal,
            onDelta: (d) => {
              emitted = true;
              a.onDelta(d);
            },
            onMeta,
            onStatus: a.onStatus,
          });
        } else if (curReq.stream && !adapter.nonStreaming) {
          const parser = adapter.createParser(curReq);
          const withExt = parser as typeof parser & {
            comment?: (t: string) => ParserOut[];
            debug?: unknown[];
            continuation?: () => ChatRequest | null;
          };
          let headers: Record<string, string> = {};
          const res = await streamHttp(
            wire,
            a.signal,
            {
              onOpen: (_status, h) => {
                headers = h;
                const rl = rateLimitFrom(h);
                if (rl) onMeta({ rateLimit: rl });
              },
              onEvents: (evs) => {
                for (const ev of evs) dispatch(parser.push(ev));
              },
              onComment: (text) => {
                if (withExt.comment) dispatch(withExt.comment(text));
              },
            },
            adapter.parseError,
          );
          dispatch(parser.end());
          nextContinuation = withExt.continuation?.() ?? null;
          const kept: Record<string, string> = {};
          for (const [k, v] of Object.entries(headers)) if (KEEP_HEADERS.test(k)) kept[k] = v;
          response = { status: res.status, headers: kept, stats: { ...stats }, debug: withExt.debug?.length ? withExt.debug : undefined };
        } else {
          const res = await fetchHttp(wire, { signal: a.signal, parseError: adapter.parseError, timeoutMs: 600_000 });
          const rl = rateLimitFrom(res.headers);
          if (rl) onMeta({ rateLimit: rl });
          let json: unknown;
          try {
            json = JSON.parse(res.body);
          } catch {
            throw new ProviderError(`${r.cfg.label} returned a response that isn't JSON`, res.status, "server", false, null, res.body.slice(0, 2000));
          }
          dispatch(adapter.parseResponse(json, curReq));
          response = redactForDebug(json);
        }
        noteOutcome(r.cfg, r.def, null);
        break;
      } catch (e) {
        if (isAbortError(e) || a.signal.aborted) throw isAbortError(e) ? e : abortError();
        const pe = toProviderError(e);
        noteOutcome(r.cfg, r.def, pe);
        const localDown = localTarget && (pe.code === "network" || pe.code === "timeout");
        const delay = emitted || localDown ? null : retryDelay(pe, attempt);
        if (delay === null) throw pe;
        await waitWithCountdown(delay, pe, a.signal, a.onStatus);
      }
    }
    if (!nextContinuation) break;
    curReq = nextContinuation;
  }

  // cost: provider-reported, else estimated from catalog prices (local = $0)
  if (stats.cost === undefined && (stats.promptTokens !== undefined || stats.completionTokens !== undefined)) {
    const model = curReq.model ?? getModel(curReq.ref);
    const est = estimateCost(stats as MessageStats, model);
    if (est !== undefined) onMeta(model?.local ? { cost: est } : { cost: est, costEstimated: true });
  }
  return { request: debugRequest, response };
}

/* ───────────── runUtility */

export async function runUtility(
  ref: ModelRef,
  system: string,
  messages: Pick<ChatMessage, "role" | "content">[],
  opts: { maxTokens: number; signal?: AbortSignal },
): Promise<string> {
  const s = settings();
  const target = ref || s.utilityModel || s.defaultModels.chat;
  const now = Date.now();
  const msgs: ChatMessage[] = messages.map((m, i) => ({
    id: `utility-${i}`,
    convId: "utility",
    parentId: i ? `utility-${i - 1}` : null,
    seq: i,
    role: m.role,
    content: m.content,
    createdAt: now,
  }));
  const req = buildChatRequest({ ref: target, system, messages: msgs, params: { enabled: {}, values: {}, extraBody: "" }, webSearch: false, tools: [], stream: false });
  req.params.maxTokens = opts.maxTokens;
  const rc = req.model?.caps.reasoning;
  const kind = resolveProvider(req.providerId)?.cfg.kind;
  if (rc && rc.control !== "fixed") {
    // keep small utility calls from spending their budget on thinking
    req.params.maxTokens = Math.max(opts.maxTokens, 2048);
    if (kind === "openrouter") {
      if (!/^anthropic\//.test(req.modelId)) req.params.reasoning = { effort: "low" };
    } else if (rc.canDisable) req.params.reasoning = { enabled: false };
    else if (rc.efforts?.length) req.params.reasoning = { effort: rc.efforts.find((e) => e !== "none") ?? rc.efforts[0] };
  } else if (rc) req.params.maxTokens = Math.max(opts.maxTokens, 2048);

  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (opts.signal?.aborted) ctrl.abort();
  let text = "";
  try {
    await runModel({ request: req, signal: ctrl.signal, onDelta: (d) => (text += d.content ?? ""), onMeta: () => undefined });
  } finally {
    opts.signal?.removeEventListener("abort", onAbort);
  }
  const out = text.trim();
  if (!out) throw new ProviderError("The model returned an empty reply.", null, "unknown", false, null);
  return out;
}
