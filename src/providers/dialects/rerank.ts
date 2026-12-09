// Document Rerank dialect (POST /rerank).
import type { MessageStats, RerankItem } from "../../core/types";
import { deepMerge, isPlainObject } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import { ProviderError, type ChatRequest, type DialectAdapter, type ParserOut, type ProviderContext, type WireRequest } from "../types";
import { asArray, asNumber, asRecord, asString, joinUrl, redactForDebug } from "../util";
import { bodyPassthrough, dialectHeaders, lastUserMessage, nonStreamingParser, usageFrom } from "./_media";

export function extractRerankInput(req: ChatRequest): { query: string; documents: string[] } {
  const user = lastUserMessage(req);
  const userText = user?.content?.trim() ?? "";

  if (req.params.rerankDocs?.length) {
    const documents = req.params.rerankDocs.map((d) => d.trim()).filter(Boolean);
    return { query: userText, documents };
  }

  const textAtts = (user?.attachments ?? []).filter((a) => a.kind === "text" && !!a.text?.trim());
  if (textAtts.length) {
    return { query: userText, documents: textAtts.map((a) => a.text!.trim()) };
  }

  const blocks = /\r?\n---\r?\n/.test(userText)
    ? userText.split(/\r?\n---\r?\n/)
    : userText.split(/\r?\n\s*\r?\n/);
  const cleaned = blocks.map((b) => b.trim()).filter(Boolean);
  return {
    query: cleaned[0] ?? "",
    documents: cleaned.slice(1),
  };
}

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const { query, documents } = extractRerankInput(req);
  if (!query || documents.length < 1) {
    throw new ProviderError(
      "Provide a query and at least one candidate document to rerank (separate them with blank lines or ---, or attach text files).",
      null,
      "invalid_request",
      false,
      null,
    );
  }

  const body: Record<string, unknown> = {
    model: req.modelId,
    query,
    documents,
    ...(req.params.rerankTopN != null ? { top_n: req.params.rerankTopN } : {}),
  };
  deepMerge(body, bodyPassthrough(req.passthrough));
  deepMerge(body, req.extraBody);

  return {
    url: joinUrl(ctx.baseUrl, ctx.def.paths.rerank ?? "/rerank"),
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

  const { query, documents } = extractRerankInput(req);
  const results: RerankItem[] = [];
  for (const [i, raw] of asArray(r.results).entries()) {
    const entry = asRecord(raw);
    if (!entry) continue;
    const index = asNumber(entry.index) ?? i;
    const relevanceScore = asNumber(entry.relevance_score) ?? asNumber(entry.relevanceScore) ?? asNumber(entry.score) ?? 0;
    let document: string;
    if (typeof entry.document === "string") document = entry.document;
    else if (isPlainObject(entry.document)) document = asString(entry.document.text) ?? documents[index] ?? "";
    else document = documents[index] ?? "";
    results.push({ index, relevanceScore, document });
  }

  const id = asString(r.id);
  const model = asString(r.model) ?? req.modelId;
  const provider = asString(r.provider);

  const out: ParserOut[] = [
    {
      delta: {
        rerank: {
          ...(id ? { id } : {}),
          model,
          ...(provider ? { provider } : {}),
          query,
          results,
        },
      },
    },
  ];

  const meta: Partial<MessageStats> = {
    model,
    ...(provider ? { provider } : {}),
    ...(id ? { generationId: id } : {}),
    ...usageFrom(r.usage),
  };
  if (Object.keys(meta).length) out.push({ meta });
  return out;
}

export const rerankAdapter: DialectAdapter = {
  dialect: "rerank",
  nonStreaming: true,
  buildRequest,
  createParser: (req) => nonStreamingParser(parseResponse, req),
  parseResponse,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};
