// Video Generation dialect (POST /videos + async job polling).
import type { GeneratedVideo, MessageStats } from "../../core/types";
import { deepMerge } from "../../params/state";
import type { ProviderDefImpl } from "../defs";
import { errorFromHttp, errorFromObject } from "../errors";
import { applyAuth } from "../keys";
import { fetchHttp } from "../transport";
import { ProviderError, type ChatRequest, type DialectAdapter, type DialectExecuteHooks, type ParserOut, type ProviderContext, type WireRequest } from "../types";
import { asArray, asNumber, asRecord, asString, dataUrlMime, joinUrl, redactForDebug, sleep } from "../util";
import { bodyPassthrough, dialectHeaders, lastUserMessage, nonStreamingParser, usageFrom } from "./_media";

const VIDEO_POLL_TIMEOUT_MS = 15 * 60_000;
let pollIntervalMs = 4000;

/** Test helper to adjust video polling cadence without waiting 4s per poll. */
export function setVideoPollIntervalMs(ms: number): number {
  const prev = pollIntervalMs;
  pollIntervalMs = Math.max(0, ms);
  return prev;
}

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const user = lastUserMessage(req);
  const prompt = user?.content?.trim() ?? "";
  const firstImage = (user?.attachments ?? []).find((a) => a.kind === "image" && !!a.dataUrl)?.dataUrl;
  if (!prompt && !firstImage) {
    throw new ProviderError("Enter a prompt or attach a reference image to generate a video.", null, "invalid_request", false, null);
  }

  const vc = req.params.videoConfig;
  const body: Record<string, unknown> = {
    model: req.modelId,
    prompt,
    ...(vc?.duration != null ? { duration: vc.duration } : {}),
    ...(vc?.resolution ? { resolution: vc.resolution } : {}),
    ...(vc?.aspectRatio ? { aspect_ratio: vc.aspectRatio } : {}),
    ...(firstImage ? { image_url: firstImage } : {}),
  };
  deepMerge(body, bodyPassthrough(req.passthrough));
  deepMerge(body, req.extraBody);

  return {
    url: joinUrl(ctx.baseUrl, ctx.def.paths.video ?? "/videos"),
    method: "POST",
    headers: dialectHeaders(req, ctx, "application/json", "application/json"),
    body: JSON.stringify(body),
    framing: "none",
    auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
    debugBody: redactForDebug(body),
  };
}

function extractVideos(r: Record<string, unknown>): GeneratedVideo[] {
  const seen = new Set<string>();
  const out: GeneratedVideo[] = [];
  const push = (ref: string | undefined, mime?: string, durationSec?: number, posterRef?: string) => {
    if (!ref || seen.has(ref)) return;
    seen.add(ref);
    const item: GeneratedVideo = { ref, mime: mime || dataUrlMime(ref) || "video/mp4" };
    if (durationSec !== undefined) item.durationSec = durationSec;
    if (posterRef) item.posterRef = posterRef;
    out.push(item);
  };

  for (const u of asArray(r.unsigned_urls)) if (typeof u === "string") push(u);
  for (const u of asArray(r.urls)) if (typeof u === "string") push(u);

  const vu = r.video_url;
  if (typeof vu === "string") push(vu);
  else if (asRecord(vu)) push(asString(asRecord(vu)?.url));

  for (const raw of asArray(r.data)) {
    if (typeof raw === "string") {
      push(raw);
      continue;
    }
    const item = asRecord(raw);
    if (!item) continue;
    const url = asString(item.url) ?? asString(item.video_url);
    const b64 = asString(item.b64_json);
    const mime = asString(item.mime) ?? asString(item.mime_type) ?? "video/mp4";
    const dur = asNumber(item.durationSec) ?? asNumber(item.duration);
    const poster = asString(item.posterRef) ?? asString(item.poster_url);
    if (url) push(url, mime, dur, poster);
    else if (b64) push(`data:${mime};base64,${b64}`, mime, dur, poster);
  }

  for (const raw of asArray(r.videos)) {
    if (typeof raw === "string") {
      push(raw);
      continue;
    }
    const item = asRecord(raw);
    if (!item) continue;
    push(
      asString(item.url) ?? asString(item.ref) ?? asString(asRecord(item.video_url)?.url),
      asString(item.mime),
      asNumber(item.durationSec) ?? asNumber(item.duration),
      asString(item.posterRef) ?? asString(item.poster_url),
    );
  }

  return out;
}

function metaFromVideo(r: Record<string, unknown>, req: ChatRequest, fallbackId?: string): Partial<MessageStats> {
  const id = asString(r.id) ?? fallbackId;
  const model = asString(r.model) ?? req.modelId;
  const provider = asString(r.provider);
  const cost = asNumber(r.cost);
  return {
    model,
    ...(provider ? { provider } : {}),
    ...(id ? { generationId: id } : {}),
    ...usageFrom(r.usage),
    ...(cost !== undefined ? { cost } : {}),
  };
}

function parseResponse(json: unknown, req: ChatRequest): ParserOut[] {
  const r = asRecord(json);
  if (!r) return [];
  if (r.error !== undefined && r.error !== null) throw errorFromObject(r, null);
  const videos = extractVideos(r);
  const out: ParserOut[] = [];
  if (videos.length) out.push({ delta: { videos } });
  const meta = metaFromVideo(r, req);
  if (Object.keys(meta).length) out.push({ meta });
  return out;
}

function terminalError(status: string, r: Record<string, unknown>): ProviderError {
  const errObj = asRecord(r.error);
  const msg =
    asString(errObj?.message) ??
    asString(r.error) ??
    asString(r.failure_reason) ??
    asString(r.message) ??
    `Video generation ${status}.`;
  return new ProviderError(msg, null, status === "failed" || status === "error" ? "server" : "unknown", false, null, r);
}

async function execute(req: ChatRequest, ctx: ProviderContext, wire: WireRequest, hooks: DialectExecuteHooks): Promise<unknown> {
  const initRes = await fetchHttp(wire, { signal: hooks.signal, parseError: errorFromHttp, timeoutMs: 120_000 });
  let initJson: unknown;
  try {
    initJson = JSON.parse(initRes.body);
  } catch {
    throw new ProviderError("Video provider returned invalid JSON.", initRes.status, "server", false, null, initRes.body.slice(0, 1000));
  }
  const r = asRecord(initJson);
  if (!r) throw new ProviderError("Video provider returned an empty response.", initRes.status, "server", false, null);
  if (r.error !== undefined && r.error !== null) throw errorFromObject(r, initRes.status);

  const initStatus = asString(r.status)?.toLowerCase() ?? "";
  if (initStatus === "failed" || initStatus === "cancelled" || initStatus === "expired" || initStatus === "error") {
    throw terminalError(initStatus, r);
  }

  const immediate = extractVideos(r);
  if (immediate.length && (!initStatus || initStatus === "completed" || initStatus === "succeeded")) {
    hooks.onDelta({ videos: immediate });
    hooks.onMeta(metaFromVideo(r, req));
    return redactForDebug(r);
  }

  const jobId = asString(r.id);
  const rawPoll = asString(r.polling_url);
  const pollUrl = rawPoll
    ? joinUrl(ctx.baseUrl, rawPoll)
    : jobId
      ? `${joinUrl(ctx.baseUrl, ctx.def.paths.video ?? "/videos")}/${encodeURIComponent(jobId)}`
      : null;

  if (!pollUrl) {
    throw new ProviderError("Video generation started without a job ID or polling URL.", initRes.status, "server", false, null, r);
  }

  hooks.onStatus?.("Video generation queued…");
  const deadline = Date.now() + VIDEO_POLL_TIMEOUT_MS;

  for (;;) {
    await sleep(pollIntervalMs, hooks.signal);
    const pollWire = applyAuth(
      {
        url: pollUrl,
        method: "GET",
        headers: {
          Accept: "application/json",
          ...(ctx.def.staticHeaders ?? {}),
          ...(ctx.cfg.headers ?? {}),
        },
        framing: "none",
        auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
        debugBody: null,
      },
      ctx.cfg,
      ctx.def as ProviderDefImpl,
    );

    const pollRes = await fetchHttp(pollWire, { signal: hooks.signal, parseError: errorFromHttp, timeoutMs: 60_000 });
    let pollJson: unknown;
    try {
      pollJson = JSON.parse(pollRes.body);
    } catch {
      throw new ProviderError("Video polling returned invalid JSON.", pollRes.status, "server", false, null, pollRes.body.slice(0, 1000));
    }
    const pr = asRecord(pollJson) ?? {};
    if (pr.error !== undefined && pr.error !== null) throw errorFromObject(pr, pollRes.status);

    const status = asString(pr.status)?.toLowerCase() ?? "";
    if (status === "failed" || status === "cancelled" || status === "expired" || status === "error") {
      throw terminalError(status, pr);
    }

    const videos = extractVideos(pr);
    if (status === "completed" || status === "succeeded" || (videos.length > 0 && !status)) {
      if (!videos.length) {
        throw new ProviderError("Video generation completed without returning a video URL.", pollRes.status, "server", false, null, pr);
      }
      hooks.onDelta({ videos });
      hooks.onMeta(metaFromVideo(pr, req, jobId));
      return redactForDebug(pr);
    }

    const progress = asNumber(pr.progress);
    if (progress !== undefined) hooks.onStatus?.(`Generating video… ${Math.round(progress)}%`);
    else if (status === "in_progress" || status === "processing" || status === "running") hooks.onStatus?.("Generating video…");
    else hooks.onStatus?.(`Video generation ${status || "queued"}…`);

    if (Date.now() >= deadline) {
      throw new ProviderError("Video generation timed out after 15 minutes.", null, "timeout", false, null);
    }
  }
}

export const videoAdapter: DialectAdapter = {
  dialect: "video",
  nonStreaming: true,
  buildRequest,
  createParser: (req) => nonStreamingParser(parseResponse, req),
  parseResponse,
  execute,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};
