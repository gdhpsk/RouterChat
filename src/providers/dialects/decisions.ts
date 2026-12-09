// OpenRouter Decisions API dialect (POST /api/alpha/decisions).
import type { DecisionAnswer, DecisionQuestion, MessageStats } from "../../core/types";
import { deepMerge } from "../../params/state";
import { errorFromHttp, errorFromObject } from "../errors";
import type { ChatRequest, DialectAdapter, ParserOut, ProviderContext, WireRequest } from "../types";
import { asRecord, asString, dataUrlBase64, joinUrl, redactForDebug, trimSlash } from "../util";
import { audioFormatFromMime, bodyPassthrough, dialectHeaders, lastUserMessage, nonStreamingParser, usageFrom } from "./_media";

export const DEFAULT_DECISION_QUESTIONS: Record<string, DecisionQuestion> = {
  overall_quality: {
    type: "score",
    instructions: "Rate the overall quality of the input.",
    criteria: ["Poor", "Fair", "Good", "Great", "Excellent"],
  },
  passes_check: {
    type: "noul",
    instructions: "Does the input meet high quality standards?",
  },
};

export function resolveDecisionsUrl(ctx: ProviderContext): string {
  const configured = ctx.def.paths.decisions;
  if (configured && /^https?:\/\//i.test(configured)) return configured;
  const base = trimSlash(ctx.baseUrl);
  if (/\/v1$/i.test(base)) return base.replace(/\/v1$/i, "/alpha/decisions");
  if (configured) {
    try {
      return new URL(configured.replace(/^\/+/, ""), `${base}/`).toString();
    } catch {
      /* fall through */
    }
  }
  return joinUrl(base, "/alpha/decisions");
}

function questionsFor(req: ChatRequest): Record<string, DecisionQuestion> {
  if (req.params.decisionQuestions && Object.keys(req.params.decisionQuestions).length) {
    return req.params.decisionQuestions;
  }
  return DEFAULT_DECISION_QUESTIONS;
}

function buildState(req: ChatRequest): unknown[] {
  const state: unknown[] = [];
  if (req.system.trim()) state.push({ type: "text", text: req.system.trim() });
  const user = lastUserMessage(req);
  if (user) {
    if (user.content.trim()) state.push({ type: "text", text: user.content });
    for (const a of user.attachments ?? []) {
      if (a.kind === "text") {
        state.push({ type: "text", text: `<file name="${a.name}">\n${a.text ?? ""}\n</file>` });
      } else if (a.kind === "image" && a.dataUrl) {
        state.push({ type: "image_url", image_url: { url: a.dataUrl } });
      } else if (a.kind === "audio" && a.dataUrl) {
        state.push({ type: "input_audio", input_audio: { data: dataUrlBase64(a.dataUrl), format: audioFormatFromMime(a.mime) } });
      } else if (a.kind === "video" && a.dataUrl) {
        state.push({ type: "video_url", video_url: { url: a.dataUrl } });
      } else if (a.kind === "pdf" && a.text) {
        state.push({ type: "text", text: `<file name="${a.name}">\n${a.text}\n</file>` });
      }
    }
  }
  if (!state.length) state.push({ type: "text", text: "" });
  return state;
}

function buildRequest(req: ChatRequest, ctx: ProviderContext): WireRequest {
  const body: Record<string, unknown> = {
    model: req.modelId,
    state: buildState(req),
    questions: questionsFor(req),
  };
  deepMerge(body, bodyPassthrough(req.passthrough));
  deepMerge(body, req.extraBody);

  return {
    url: resolveDecisionsUrl(ctx),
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

  const id = asString(r.id);
  const model = asString(r.model) ?? req.modelId;
  const provider = asString(r.provider);
  const answers = (asRecord(r.answers) ?? {}) as Record<string, DecisionAnswer>;
  const questions = questionsFor(req);

  const out: ParserOut[] = [
    {
      delta: {
        decision: {
          ...(id ? { id } : {}),
          model,
          ...(provider ? { provider } : {}),
          answers,
          questions,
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

export const decisionsAdapter: DialectAdapter = {
  dialect: "decisions",
  nonStreaming: true,
  buildRequest,
  createParser: (req) => nonStreamingParser(parseResponse, req),
  parseResponse,
  parseError: (status, body, headers) => errorFromHttp(status, body, headers),
};
