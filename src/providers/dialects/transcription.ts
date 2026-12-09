// Speech-to-Text (Transcription) dialect (POST /audio/transcriptions).
import type { Attachment, MessageStats } from "../../core/types";
import { deepMerge } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import { fetchHttp } from "../transport";
import { ProviderError, type ChatRequest, type DialectAdapter, type DialectExecuteHooks, type ParserOut, type ProviderContext, type WireRequest } from "../types";
import { asRecord, asString, dataUrlBase64, dataUrlMime, joinUrl, redactForDebug } from "../util";
import {
  base64ToBytes,
  bodyPassthrough,
  buildMultipartFormData,
  dialectHeaders,
  lastUserMessage,
  nonStreamingParser,
  usageFrom,
} from "./_media";

function findAudioAttachment(req: ChatRequest): Attachment | undefined {
  const user = lastUserMessage(req);
  const atts = user?.attachments ?? [];
  return atts.find((a) => a.kind === "audio" && !!a.dataUrl) ?? atts.find((a) => a.kind === "video" && !!a.dataUrl);
}

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const att = findAudioAttachment(req);
  if (!att?.dataUrl) {
    throw new ProviderError("Attach or record an audio file to transcribe.", null, "invalid_request", false, null);
  }
  const userText = lastUserMessage(req)?.content?.trim() ?? "";
  const url = joinUrl(ctx.baseUrl, ctx.def.paths.transcription ?? "/audio/transcriptions");

  if (ctx.def.kind === "openrouter") {
    const body: Record<string, unknown> = {
      model: req.modelId,
      file: att.dataUrl,
      response_format: "json",
      ...(userText ? { prompt: userText } : {}),
    };
    deepMerge(body, bodyPassthrough(req.passthrough));
    deepMerge(body, req.extraBody);
    return {
      url,
      method: "POST",
      headers: dialectHeaders(req, ctx, "application/json", "application/json"),
      body: JSON.stringify(body),
      framing: "none",
      auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
      debugBody: redactForDebug(body),
    };
  }

  // OpenAI / Groq / OpenAI-compatible: multipart/form-data encoded to base64
  const mime = att.mime || dataUrlMime(att.dataUrl) || "audio/wav";
  const filename = att.name || "audio.wav";
  const fields: Parameters<typeof buildMultipartFormData>[0] = [
    { name: "file", file: { filename, contentType: mime, bytes: base64ToBytes(dataUrlBase64(att.dataUrl)) } },
    { name: "model", value: req.modelId },
    { name: "response_format", value: "json" },
  ];
  if (userText) fields.push({ name: "prompt", value: userText });

  const extra = { ...bodyPassthrough(req.passthrough), ...req.extraBody };
  for (const [k, v] of Object.entries(extra)) {
    if (v !== undefined && v !== null) fields.push({ name: k, value: typeof v === "string" ? v : JSON.stringify(v) });
  }

  const { contentType, bodyBase64 } = buildMultipartFormData(fields);
  return {
    url,
    method: "POST",
    headers: dialectHeaders(req, ctx, contentType, "application/json"),
    bodyBase64,
    framing: "none",
    auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
    debugBody: {
      model: req.modelId,
      file: filename,
      mime,
      response_format: "json",
      ...(userText ? { prompt: userText } : {}),
    },
  };
}

function parseResponse(json: unknown, req: ChatRequest): ParserOut[] {
  const r = asRecord(json);
  if (!r) return [];
  if (r.error !== undefined && r.error !== null) throw errorFromObject(r, null);

  const text = asString(r.text) ?? "";
  const out: ParserOut[] = [];
  if (typeof r.text === "string") out.push({ delta: { content: text } });
  const meta: Partial<MessageStats> = {
    model: asString(r.model) ?? req.modelId,
    ...(asString(r.provider) ? { provider: asString(r.provider) } : {}),
    ...(asString(r.id) ? { generationId: asString(r.id) } : {}),
    ...usageFrom(r.usage),
  };
  if (Object.keys(meta).length) out.push({ meta });
  return out;
}

async function execute(req: ChatRequest, _ctx: ProviderContext, wire: WireRequest, hooks: DialectExecuteHooks): Promise<unknown> {
  const res = await fetchHttp(wire, { signal: hooks.signal, parseError: errorFromHttp, timeoutMs: 300_000 });
  let parsed: unknown;
  try {
    parsed = JSON.parse(res.body);
  } catch {
    parsed = { text: res.body.trim() };
  }
  for (const o of parseResponse(parsed, req)) {
    if ("delta" in o) hooks.onDelta(o.delta);
    else if ("meta" in o) hooks.onMeta(o.meta);
    else if ("status" in o) hooks.onStatus?.(o.status);
  }
  return redactForDebug(parsed);
}

export const transcriptionAdapter: DialectAdapter = {
  dialect: "transcription",
  nonStreaming: true,
  buildRequest,
  createParser: (req) => nonStreamingParser(parseResponse, req),
  parseResponse,
  execute,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};
