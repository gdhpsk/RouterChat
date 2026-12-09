// Builds the ChatRequest of one model call: model resolution, system prompt, tool set, history path (screenshot
// pruning), blob resolution.
import type { Attachment, ChatMessage, Conversation, Dialect, ModelRef } from "../core/types";
import { resolveBlobForApi } from "../state/actions";
import type { CanonicalParams, ChatRequest } from "../providers/types";
import { pruneScreenshots } from "./tools/computer";
import { pruneOldToolResults } from "./contextGuard";
import { buildToolSet, type ToolSet, type ToolSetOpts } from "./toolset";
import { joinSystem, systemParts, type SystemPart } from "./system";
import { settings, type Runtime } from "./runtime";

export const SPECIALIZED_DIALECTS: ReadonlySet<Dialect> = new Set<Dialect>([
  "decisions",
  "speech",
  "transcription",
  "embeddings",
  "rerank",
  "video",
  "image",
]);

export function isSpecializedDialect(dialect: Dialect | undefined): boolean {
  return !!dialect && SPECIALIZED_DIALECTS.has(dialect);
}

export interface BuiltRequest {
  request: ChatRequest;
  ts: ToolSet;
  parts: SystemPart[];
}

const isBlob = (s: unknown): s is string => typeof s === "string" && s.startsWith("rcblob:");

async function resolveRef(ref: string): Promise<string | null> {
  if (!isBlob(ref)) return ref;
  try {
    return await resolveBlobForApi(ref);
  } catch {
    return null;
  }
}

async function resolveAttachment(a: Attachment): Promise<Attachment | null> {
  if (!a.dataUrl || !isBlob(a.dataUrl)) return a;
  const url = await resolveRef(a.dataUrl);
  if (url === null) return a.text ? { ...a, dataUrl: undefined } : null;
  return { ...a, dataUrl: url };
}

/** Path → request history: pending/notice dropped by the provider layer; screenshots & old bulky tool outputs pruned; BlobRefs resolved to data: URLs. */
export async function resolveHistory(path: ChatMessage[], contextLength?: number): Promise<ChatMessage[]> {
  const keep = Math.max(1, settings().computer.keepScreens || 3);
  const pruned = pruneOldToolResults(
    pruneScreenshots(
      path.filter((m) => !m.pending && !m.notice),
      keep,
    ),
    { contextLength },
  );
  const out: ChatMessage[] = [];
  for (const m of pruned) {
    let next = m;
    if (m.attachments?.length) {
      const atts = (await Promise.all(m.attachments.map(resolveAttachment))).filter((a): a is Attachment => !!a);
      next = { ...next, attachments: atts };
    }
    if (m.images?.length) {
      const imgs = (await Promise.all(m.images.map(resolveRef))).filter((x): x is string => !!x);
      next = { ...next, images: imgs.length ? imgs : undefined };
    }
    if (m.toolImages?.length) {
      const imgs = (await Promise.all(m.toolImages.map(resolveRef))).filter((x): x is string => !!x);
      next = { ...next, toolImages: imgs.length ? imgs : undefined };
    }
    out.push(next);
  }
  return out;
}

export function contextLengthOf(rt: Runtime, ref: ModelRef): number | undefined {
  try {
    const m = rt.providers.getModel(ref);
    return m?.caps?.contextLength ?? m?.context_length ?? undefined;
  } catch {
    return undefined;
  }
}

export async function buildRequest(
  rt: Runtime,
  conv: Conversation,
  path: ChatMessage[],
  opts: ToolSetOpts & { model?: ModelRef; stream?: boolean; systemOverride?: string } = {},
): Promise<BuiltRequest> {
  const ref = opts.model || conv.model;
  const ctxLen = contextLengthOf(rt, ref);
  let ts = await buildToolSet(rt, conv, opts);
  let parts = opts.systemOverride !== undefined ? [] : await systemParts(rt, conv, ts, path, ctxLen);
  const system = opts.systemOverride ?? joinSystem(parts);
  const messages = await resolveHistory(path, ctxLen);
  let request = rt.providers.buildChatRequest({
    ref,
    system,
    messages,
    params: conv.params,
    webSearch: !!conv.tools?.web,
    tools: ts.defs,
    convId: conv.id,
    stream: opts.stream,
  });
  if (isSpecializedDialect(request.dialect)) {
    const own = conv.systemPrompt?.trim() ?? "";
    parts =
      opts.systemOverride !== undefined
        ? []
        : own
          ? [{ source: "conversation", label: "Chat instructions", text: own, editTarget: { kind: "conversation" } }]
          : [];
    const plainSystem = opts.systemOverride ?? own;
    ts = { harness: false, mode: ts.mode, defs: [], local: new Set(), mcp: new Map(), mcpRefs: [], computer: null };
    const cleanReq = rt.providers.buildChatRequest({
      ref,
      system: plainSystem,
      messages,
      params: conv.params,
      webSearch: false,
      tools: [],
      convId: conv.id,
      stream: opts.stream,
    });
    request = { ...cleanReq, tools: [] };
  }
  const decisionQuestions = conv.decisionRubric?.questions;
  const hasDecisionQuestions = !!decisionQuestions && Object.keys(decisionQuestions).length > 0;
  const hasRerankDocs = !!conv.rerankDocs && conv.rerankDocs.length > 0;
  if (hasDecisionQuestions || hasRerankDocs) {
    const params: CanonicalParams = { ...request.params };
    if (hasDecisionQuestions) params.decisionQuestions = decisionQuestions;
    if (hasRerankDocs) params.rerankDocs = conv.rerankDocs;
    request = { ...request, params };
  }
  return { request, ts, parts };
}
