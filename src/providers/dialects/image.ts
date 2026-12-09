// Dedicated Image Generation dialect (POST /images on OpenRouter, POST /images/generations on OpenAI).
import type { MessageStats, StreamDelta } from "../../core/types";
import { deepMerge } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import { ProviderError, type ChatRequest, type DialectAdapter, type ParserOut, type ProviderContext, type WireRequest } from "../types";
import { asArray, asRecord, asString, joinUrl, redactForDebug } from "../util";
import { bodyPassthrough, dialectHeaders, lastUserMessage, nonStreamingParser, usageFrom } from "./_media";

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const user = lastUserMessage(req);
  const prompt = user?.content?.trim() ?? "";
  if (!prompt) throw new ProviderError("Enter a prompt to generate an image.", null, "invalid_request", false, null);

  const inputRefs = (user?.attachments ?? []).filter((a) => a.kind === "image" && !!a.dataUrl).map((a) => a.dataUrl!);
  const ic = req.params.imageConfig;

  const body: Record<string, unknown> = {
    model: req.modelId,
    prompt,
    ...(ic?.aspectRatio ? { aspect_ratio: ic.aspectRatio } : {}),
    ...(ic?.imageSize ? { resolution: ic.imageSize, size: ic.imageSize } : {}),
    ...(inputRefs.length ? { input_references: inputRefs } : {}),
  };
  deepMerge(body, bodyPassthrough(req.passthrough));
  deepMerge(body, req.extraBody);

  const defaultPath = ctx.def.kind === "openrouter" ? "/images" : "/images/generations";
  return {
    url: joinUrl(ctx.baseUrl, ctx.def.paths.image ?? defaultPath),
    method: "POST",
    headers: dialectHeaders(req, ctx, "application/json", "application/json"),
    body: JSON.stringify(body),
    framing: "none",
    auth: { providerId: ctx.cfg.id, style: ctx.def.auth },
    debugBody: redactForDebug(body),
  };
}

function parseResponse(json: unknown, req: ChatRequest): ParserOut[] {
  const r = asRecord(json);
  if (!r) return [];
  if (r.error !== undefined && r.error !== null) throw errorFromObject(r, null);

  const images: string[] = [];
  let revisedPrompt = "";

  for (const raw of asArray(r.data)) {
    if (typeof raw === "string" && raw) {
      images.push(raw);
      continue;
    }
    const item = asRecord(raw);
    if (!item) continue;
    const url = asString(item.url);
    const b64 = asString(item.b64_json);
    const mime = asString(item.mime) ?? asString(item.mime_type) ?? "image/png";
    if (url) images.push(url);
    else if (b64) images.push(`data:${mime};base64,${b64}`);
    const rp = asString(item.revised_prompt);
    if (rp && !revisedPrompt) revisedPrompt = rp;
  }

  for (const raw of asArray(r.images)) {
    if (typeof raw === "string" && raw) {
      images.push(raw);
      continue;
    }
    const item = asRecord(raw);
    if (!item) continue;
    const url = asString(item.url) ?? asString(asRecord(item.image_url)?.url);
    const b64 = asString(item.b64_json);
    const mime = asString(item.mime) ?? asString(item.mime_type) ?? "image/png";
    if (url) images.push(url);
    else if (b64) images.push(`data:${mime};base64,${b64}`);
  }

  const out: ParserOut[] = [];
  const delta: StreamDelta = {};
  if (images.length) delta.images = images;
  if (revisedPrompt) delta.content = revisedPrompt;
  if (Object.keys(delta).length) out.push({ delta });

  const id = asString(r.id);
  const model = asString(r.model) ?? req.modelId;
  const provider = asString(r.provider);
  const meta: Partial<MessageStats> = {
    model,
    ...(provider ? { provider } : {}),
    ...(id ? { generationId: id } : {}),
    ...usageFrom(r.usage),
  };
  if (Object.keys(meta).length) out.push({ meta });
  return out;
}

export const imageAdapter: DialectAdapter = {
  dialect: "image",
  nonStreaming: true,
  buildRequest,
  createParser: (req) => nonStreamingParser(parseResponse, req),
  parseResponse,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};
