// Text-to-Speech (Speech) dialect (POST /audio/speech).
import type { GeneratedAudio, MessageStats } from "../../core/types";
import { deepMerge } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import { fetchRaw } from "../transport";
import { ProviderError, type ChatRequest, type DialectAdapter, type DialectExecuteHooks, type ParserOut, type ProviderContext, type WireRequest } from "../types";
import { asRecord, asString, dataUrlMime, joinUrl, redactForDebug } from "../util";
import {
  base64ToBytes,
  bodyPassthrough,
  bytesToBase64,
  decodeUtf8Base64,
  detectAudioMime,
  dialectHeaders,
  lastUserMessage,
  mimeForAudioFormat,
  nonStreamingParser,
  pcm16ToWavBytes,
  usageFrom,
} from "./_media";

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const input = lastUserMessage(req)?.content?.trim() ?? "";
  if (!input) throw new ProviderError("Enter text to convert to speech.", null, "invalid_request", false, null);

  const format = req.params.speech?.format ?? "mp3";
  const voice = req.params.speech?.voice ?? "alloy";
  const body: Record<string, unknown> = {
    model: req.modelId,
    input,
    voice,
    response_format: format,
    ...(req.params.speech?.speed != null ? { speed: req.params.speech.speed } : {}),
  };
  deepMerge(body, bodyPassthrough(req.passthrough));
  deepMerge(body, req.extraBody);

  return {
    url: joinUrl(ctx.baseUrl, ctx.def.paths.speech ?? "/audio/speech"),
    method: "POST",
    headers: dialectHeaders(req, ctx, "application/json", "*/*"),
    body: JSON.stringify(body),
    framing: "none",
    auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
    debugBody: redactForDebug(body),
  };
}

function parseJsonAudio(r: Record<string, unknown>, req: ChatRequest): ParserOut[] {
  if (r.error !== undefined && r.error !== null) throw errorFromObject(r, null);
  const input = lastUserMessage(req)?.content?.trim() ?? "";
  const format = req.params.speech?.format ?? "mp3";
  const nested = asRecord(r.audio);
  const url = asString(r.url) ?? asString(r.audio_url) ?? asString(nested?.url) ?? asString(nested?.audio_url);
  const data = asString(r.data) ?? asString(nested?.data);

  let clip: GeneratedAudio | null = null;
  if (url) {
    const mime = asString(r.mime) ?? asString(nested?.mime) ?? (dataUrlMime(url) || mimeForAudioFormat(format));
    clip = { ref: url, mime, transcript: input || undefined };
  } else if (data) {
    if (data.startsWith("data:") || data.startsWith("http://") || data.startsWith("https://")) {
      clip = { ref: data, mime: dataUrlMime(data) || mimeForAudioFormat(format), transcript: input || undefined };
    } else {
      const bytes = base64ToBytes(data);
      if (format === "pcm" || format === "pcm16") {
        const wav = pcm16ToWavBytes(bytes, 24000, 1);
        clip = { ref: `data:audio/wav;base64,${bytesToBase64(wav)}`, mime: "audio/wav", transcript: input || undefined };
      } else {
        const mime = detectAudioMime(bytes, format);
        clip = { ref: `data:${mime};base64,${data}`, mime, transcript: input || undefined };
      }
    }
  }

  const out: ParserOut[] = [];
  if (clip) out.push({ delta: { audio: [clip] } });
  const meta: Partial<MessageStats> = {
    model: asString(r.model) ?? req.modelId,
    ...(asString(r.provider) ? { provider: asString(r.provider) } : {}),
    ...(asString(r.id) ? { generationId: asString(r.id) } : {}),
    ...usageFrom(r.usage),
  };
  if (Object.keys(meta).length) out.push({ meta });
  return out;
}

function parseResponse(json: unknown, req: ChatRequest): ParserOut[] {
  const r = asRecord(json);
  return r ? parseJsonAudio(r, req) : [];
}

async function execute(req: ChatRequest, _ctx: ProviderContext, wire: WireRequest, hooks: DialectExecuteHooks): Promise<unknown> {
  const res = await fetchRaw(wire, { signal: hooks.signal, responseType: "base64", timeoutMs: 300_000 });
  if (res.status < 200 || res.status >= 300) {
    const errBody = res.body || (res.bodyBase64 ? decodeUtf8Base64(res.bodyBase64) : "");
    throw errorFromHttp(res.status, errBody, res.headers);
  }

  const ct = (res.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  const input = lastUserMessage(req)?.content?.trim() ?? "";
  const reqFormat = (req.params.speech?.format ?? "mp3").toLowerCase();

  const maybeJsonText = ct.includes("application/json")
    ? (res.body || decodeUtf8Base64(res.bodyBase64 ?? ""))
    : !ct && res.bodyBase64?.startsWith("ey")
      ? decodeUtf8Base64(res.bodyBase64)
      : null;

  if (maybeJsonText !== null) {
    let json: unknown;
    try {
      json = JSON.parse(maybeJsonText);
    } catch {
      if (ct.includes("application/json")) {
        throw new ProviderError("Speech provider returned invalid JSON.", res.status, "server", false, null, maybeJsonText.slice(0, 1000));
      }
      json = undefined;
    }
    if (json !== undefined) {
      for (const o of parseResponse(json, req)) {
        if ("delta" in o) hooks.onDelta(o.delta);
        else if ("meta" in o) hooks.onMeta(o.meta);
        else if ("status" in o) hooks.onStatus?.(o.status);
      }
      return redactForDebug(json);
    }
  }

  const b64 = res.bodyBase64 ?? "";
  if (!b64) throw new ProviderError("The speech model returned empty audio.", res.status, "server", false, null);

  let mime: string;
  let ref: string;
  if (reqFormat === "pcm" || reqFormat === "pcm16" || ct.includes("pcm") || ct.includes("audio/l16")) {
    const wav = pcm16ToWavBytes(base64ToBytes(b64), 24000, 1);
    mime = "audio/wav";
    ref = `data:audio/wav;base64,${bytesToBase64(wav)}`;
  } else {
    mime = ct.startsWith("audio/") ? ct : detectAudioMime(base64ToBytes(b64), reqFormat);
    ref = `data:${mime};base64,${b64}`;
  }

  hooks.onDelta({ audio: [{ ref, mime, ...(input ? { transcript: input } : {}) }] });
  hooks.onMeta({ model: req.modelId });
  return { status: res.status, mime, bytes: Math.floor((b64.length * 3) / 4) };
}

export const speechAdapter: DialectAdapter = {
  dialect: "speech",
  nonStreaming: true,
  buildRequest,
  createParser: (req) => nonStreamingParser(parseResponse, req),
  parseResponse,
  execute,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};
