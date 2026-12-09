// Vector Embeddings dialect (POST /embeddings).
import type { EmbeddingItem, MessageStats } from "../../core/types";
import { deepMerge } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import { ProviderError, type ChatRequest, type DialectAdapter, type ParserOut, type ProviderContext, type WireRequest } from "../types";
import { asArray, asNumber, asRecord, asString, joinUrl, redactForDebug } from "../util";
import { bodyPassthrough, dialectHeaders, lastUserMessage, nonStreamingParser, usageFrom } from "./_media";

export function extractEmbeddingInputs(req: ChatRequest): string[] {
  const user = lastUserMessage(req);
  const rawText = user?.content?.trim() ?? "";
  const inputs: string[] = [];

  if (rawText) {
    if (/\r?\n---\r?\n/.test(rawText)) {
      for (const part of rawText.split(/\r?\n---\r?\n/)) {
        const t = part.trim();
        if (t) inputs.push(t);
      }
    } else if (/\r?\n\s*\r?\n/.test(rawText)) {
      const blocks = rawText.split(/\r?\n\s*\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (blocks.length >= 2) inputs.push(...blocks);
      else inputs.push(rawText);
    } else {
      inputs.push(rawText);
    }
  }

  for (const a of user?.attachments ?? []) {
    if (a.kind === "text" && a.text?.trim()) inputs.push(a.text.trim());
  }

  return inputs;
}

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const inputs = extractEmbeddingInputs(req);
  if (!inputs.length) throw new ProviderError("Enter text to generate embeddings.", null, "invalid_request", false, null);

  const body: Record<string, unknown> = {
    model: req.modelId,
    input: inputs.length === 1 ? inputs[0] : inputs,
    ...(req.params.embeddingDimensions != null ? { dimensions: req.params.embeddingDimensions } : {}),
  };
  deepMerge(body, bodyPassthrough(req.passthrough));
  deepMerge(body, req.extraBody);

  return {
    url: joinUrl(ctx.baseUrl, ctx.def.paths.embeddings ?? "/embeddings"),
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

  const inputs = extractEmbeddingInputs(req);
  const items: EmbeddingItem[] = [];
  for (const [i, raw] of asArray(r.data).entries()) {
    const entry = asRecord(raw);
    if (!entry) continue;
    const index = asNumber(entry.index) ?? i;
    const vector = asArray(entry.embedding).map((v) => Number(v));
    items.push({ index, input: inputs[index] ?? "", vector });
  }
  items.sort((a, b) => a.index - b.index);
  const dimensions = items[0]?.vector.length ?? 0;
  const model = asString(r.model) ?? req.modelId;
  const provider = asString(r.provider);

  const out: ParserOut[] = [
    {
      delta: {
        embedding: {
          model,
          ...(provider ? { provider } : {}),
          dimensions,
          items,
        },
      },
    },
  ];

  const meta: Partial<MessageStats> = {
    model,
    ...(provider ? { provider } : {}),
    ...(asString(r.id) ? { generationId: asString(r.id) } : {}),
    ...usageFrom(r.usage),
  };
  if (Object.keys(meta).length) out.push({ meta });
  return out;
}

export const embeddingsAdapter: DialectAdapter = {
  dialect: "embeddings",
  nonStreaming: true,
  buildRequest,
  createParser: (req) => nonStreamingParser(parseResponse, req),
  parseResponse,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};
