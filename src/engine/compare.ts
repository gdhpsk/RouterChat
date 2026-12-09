// Multi-model Compare / Arena mode: fans out 2–4 distinct models in parallel under one parentId with shared compareGroup.
import type {
  Annotation, Attachment, ChatMessage, DecisionResult, EmbeddingResult, GeneratedAudio, GeneratedVideo,
  MessageStats, ModelRef, ReasoningDetail, RerankResult, TokenLogprob, ToolCall,
} from "../core/types";
import { EngineError, type SendInput, type TurnEndStatus } from "../core/engine";
import { uid } from "../core/format";
import {
  appendMessage, ensureMessages, getPath, ingestAttachmentData, markUnread, patchMessage, saveDebug, setRun, updateConversation,
} from "../state/actions";
import { runStore, uiStore } from "../state/stores";
import { streamStore } from "../state/stream";
import { buildRequest } from "./request";
import { ingestAudio, ingestImage, ingestVideo, providerErrorOf } from "./turn";
import { maybeTitle } from "./titles";
import { mentionAttachments } from "./mentions";
import { recordUsage, touchRecentModel } from "./usage";
import { budgetText } from "./budget";
import { runTurnEndHooks } from "./hooks";
import { errText, getConv, isAbort, settings, type ActiveRun, type Runtime } from "./runtime";

const SNAPSHOT_MS = 2_000;

async function ingestAttachments(list: Attachment[], memoryOnly: boolean): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const a of list) {
    if (a.dataUrl && a.dataUrl.startsWith("data:")) {
      try {
        const r = await ingestAttachmentData(a.dataUrl, { thumb: a.kind === "image", memoryOnly });
        const next: Attachment = { ...a, dataUrl: r.ref };
        if (r.thumbRef) next.thumbRef = r.thumbRef;
        out.push(next);
        continue;
      } catch {
        /* keep inline data URL */
      }
    }
    out.push(a);
  }
  return out;
}

async function folderExists(rt: Runtime, path: string): Promise<boolean> {
  try {
    const r = await rt.call<boolean[]>("paths_exist", { paths: [path] });
    return !Array.isArray(r) || r[0] !== false;
  } catch {
    return true;
  }
}

function providerLabel(providerId: string): string {
  return settings().providers.find((p) => p.id === providerId)?.label ?? providerId;
}

interface SlotOutcome {
  ok: boolean;
  aborted: boolean;
  error?: string;
}

async function runCompareSlot(
  rt: Runtime,
  run: ActiveRun,
  basePath: ChatMessage[],
  asst: ChatMessage,
  ref: ModelRef,
): Promise<SlotOutcome> {
  const { convId } = run;
  const signal = run.ctrl.signal;
  const conv = getConv(convId);
  if (!conv) return { ok: false, aborted: false, error: "Conversation not found" };
  const t0 = rt.now();
  const incognito = !!conv.incognito;

  const acc = {
    content: "",
    reasoning: "",
    reasoningDetails: [] as ReasoningDetail[],
    images: [] as string[],
    audio: [] as GeneratedAudio[],
    videos: [] as GeneratedVideo[],
    decision: undefined as DecisionResult | undefined,
    embedding: undefined as EmbeddingResult | undefined,
    rerank: undefined as RerankResult | undefined,
    toolCalls: [] as ToolCall[],
    annotations: [] as Annotation[],
    logprobs: [] as TokenLogprob[],
  };
  let stats: MessageStats = { ref };
  let gotDelta = false;
  let ttft: number | undefined;

  const snapshot = (): Partial<ChatMessage> => ({
    content: acc.content,
    reasoning: acc.reasoning || undefined,
    reasoningDetails: acc.reasoningDetails.length ? acc.reasoningDetails : undefined,
    images: acc.images.length ? acc.images : undefined,
    audio: acc.audio.length ? acc.audio : undefined,
    videos: acc.videos.length ? acc.videos : undefined,
    decision: acc.decision,
    embedding: acc.embedding,
    rerank: acc.rerank,
    toolCalls: acc.toolCalls.length ? acc.toolCalls : undefined,
    annotations: acc.annotations.length ? acc.annotations : undefined,
    logprobs: acc.logprobs.length ? acc.logprobs : undefined,
  });

  let lastSnap = Date.now();
  const unFlush = streamStore.onFlush(() => {
    if (Date.now() - lastSnap < SNAPSHOT_MS) return;
    lastSnap = Date.now();
    patchMessage(convId, asst.id, snapshot(), { persist: "idle" });
  });

  const finishStream = (patch: Partial<ChatMessage>): ChatMessage => {
    unFlush();
    patchMessage(convId, asst.id, patch, { persist: "now" });
    streamStore.end(asst.id);
    rt.emit({ type: "message:done", convId, msgId: asst.id });
    return { ...asst, ...patch } as ChatMessage;
  };

  let built: Awaited<ReturnType<typeof buildRequest>>;
  try {
    built = await buildRequest(rt, conv, basePath, { model: ref });
  } catch (e) {
    if (signal.aborted || isAbort(e)) {
      finishStream({ pending: undefined, error: "Stopped", stats: { ...stats, finishReason: "stopped" } });
      return { ok: false, aborted: true };
    }
    const pe = providerErrorOf(e);
    const error = pe?.message ?? errText(e);
    finishStream({ pending: undefined, error, errorCode: pe?.code ?? "invalid_request" });
    return { ok: false, aborted: false, error };
  }

  try {
    const res = await rt.providers.runModel({
      request: built.request,
      signal,
      onDelta: (d) => {
        const offsets = { content: acc.content.length, reasoning: acc.reasoning.length };
        if (d.content) acc.content += d.content;
        if (d.reasoning) acc.reasoning += d.reasoning;
        if (d.reasoningDetails?.length) acc.reasoningDetails.push(...d.reasoningDetails);
        if (d.images?.length) acc.images.push(...d.images);
        if (d.audio?.length) acc.audio.push(...d.audio);
        if (d.videos?.length) acc.videos.push(...d.videos);
        if (d.decision !== undefined) acc.decision = d.decision;
        if (d.embedding !== undefined) acc.embedding = d.embedding;
        if (d.rerank !== undefined) acc.rerank = d.rerank;
        if (d.toolCalls) acc.toolCalls = d.toolCalls;
        if (d.annotations?.length) acc.annotations.push(...d.annotations);
        if (d.logprobs?.length) acc.logprobs.push(...d.logprobs);
        if (
          d.content ||
          d.reasoning ||
          d.toolCalls?.length ||
          d.images?.length ||
          d.audio?.length ||
          d.videos?.length ||
          d.decision ||
          d.embedding ||
          d.rerank
        ) {
          gotDelta = true;
          if (ttft === undefined) ttft = rt.now() - t0;
        }
        streamStore.push(asst.id, d);
        rt.emit({ type: "delta", convId, msgId: asst.id, delta: d, offsets });
      },
      onMeta: (m) => {
        stats = { ...stats, ...m };
      },
      onStatus: (s) => streamStore.status(asst.id, s),
    });

    const images: string[] = [];
    for (const img of acc.images) images.push(await ingestImage(rt, img, incognito));
    const audio: GeneratedAudio[] = [];
    for (const a of acc.audio) audio.push(await ingestAudio(rt, a, incognito));
    const videos: GeneratedVideo[] = [];
    for (const v of acc.videos) videos.push(await ingestVideo(rt, v, incognito));
    const empty =
      !acc.content &&
      !acc.toolCalls.length &&
      !acc.images.length &&
      !acc.audio.length &&
      !acc.videos.length &&
      !acc.decision &&
      !acc.embedding &&
      !acc.rerank &&
      !acc.reasoning;
    const finalStats: MessageStats = { ...stats, ref: stats.ref ?? ref, durationMs: rt.now() - t0 };
    if (ttft !== undefined) finalStats.ttftMs = ttft;
    const error = empty ? `Empty response${stats.finishReason ? ` (finish_reason: ${stats.finishReason})` : ""}` : undefined;
    const msg = finishStream({
      ...snapshot(),
      images: images.length ? images : undefined,
      audio: audio.length ? audio : undefined,
      videos: videos.length ? videos : undefined,
      pending: undefined,
      stats: finalStats,
      error,
      errorCode: empty ? "empty" : undefined,
    });
    if (!incognito) saveDebug(convId, asst.id, res.request, res.response);
    recordUsage(convId, msg, rt.budget);
    return { ok: !empty, aborted: false, error };
  } catch (e) {
    const aborted = signal.aborted || isAbort(e);
    const pe = providerErrorOf(e);
    const finalStats: MessageStats = {
      ...stats,
      ref: stats.ref ?? ref,
      durationMs: rt.now() - t0,
      finishReason: aborted ? "stopped" : stats.finishReason,
    };
    if (ttft !== undefined) finalStats.ttftMs = ttft;
    const hasOutput = !!(
      acc.content ||
      acc.images.length ||
      acc.audio.length ||
      acc.videos.length ||
      acc.decision ||
      acc.embedding ||
      acc.rerank
    );
    const error = aborted ? (hasOutput ? undefined : "Stopped") : (pe?.message ?? errText(e));
    const errorCode = aborted ? undefined : gotDelta ? "stream_dropped" : (pe?.code ?? "unknown");
    const msg = finishStream({ ...snapshot(), pending: undefined, stats: finalStats, error, errorCode });
    if (!aborted && !incognito) {
      try {
        const debugReq = rt.providers.previewWire(built.request).debugBody;
        saveDebug(convId, asst.id, debugReq, { error: error ?? null, code: errorCode ?? null });
      } catch {
        /* preview unavailable */
      }
    }
    if (finalStats.promptTokens !== undefined || finalStats.completionTokens !== undefined) {
      recordUsage(convId, msg, rt.budget);
    }
    return { ok: false, aborted, error };
  }
}

/**
 * Fans out one user message across 2–4 distinct models in parallel, creating sibling assistant messages
 * under the same parentId with a shared compareGroup. The first model's message becomes currentLeafId.
 */
export async function runCompare(
  rt: Runtime,
  convId: string,
  input: SendInput,
  models: ModelRef[],
): Promise<{ messageId: string; compareGroup: string }> {
  const conv = getConv(convId);
  if (!conv) throw new EngineError("not_found", "Conversation not found");
  if (rt.runs.has(convId)) {
    throw new EngineError("busy", "This conversation is still working. Wait for it to finish, or stop it first.");
  }
  if (!input.text.trim() && !input.attachments?.length) {
    throw new EngineError("invalid", "Nothing to send.");
  }

  // Deduplicate while preserving order
  const uniqueModels: ModelRef[] = [];
  const seen = new Set<string>();
  for (const raw of models ?? []) {
    const ref = typeof raw === "string" ? raw.trim() : "";
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    uniqueModels.push(ref);
  }
  if (uniqueModels.length < 2 || uniqueModels.length > 4) {
    throw new EngineError("invalid", "Compare requires 2 to 4 distinct models.");
  }

  // Preflight all selected models, workspace and budget
  for (const ref of uniqueModels) {
    let providerId: string;
    try {
      providerId = rt.providers.parseModelRef(ref).providerId;
    } catch {
      throw new EngineError("no_model", `"${ref}" isn't a valid model.`);
    }
    if (rt.providers.providerHasKey(providerId) === false) {
      throw new EngineError("no_key", `Add an API key for ${providerLabel(providerId)} to use ${ref}.`);
    }
  }
  if (conv.mode === "workspace") {
    if (!conv.workspace) throw new EngineError("unavailable", "Open a folder first.");
    if (!(await folderExists(rt, conv.workspace))) throw new EngineError("unavailable", "Folder not found");
  }
  const b = await rt.budget.check();
  if (b?.over && b.action === "block") {
    const text = `${budgetText(b)}. Raise the budget in Settings ▸ Usage to continue.`;
    if (!rt.runs.has(convId)) {
      setRun(convId, { convId, status: "paused", turnId: uid(), startedAt: rt.now(), step: 0, maxSteps: 0, pausedReason: "budget", error: text });
    }
    throw new EngineError("budget", text);
  }

  await ensureMessages(convId);
  const memoryOnly = !!conv.incognito;
  let atts = await ingestAttachments(input.attachments ?? [], memoryOnly);
  const cur = getConv(convId) ?? conv;
  if (cur.mode === "workspace" && cur.workspace && settings().attachMentions) {
    try {
      atts = [...atts, ...(await ingestAttachments(await mentionAttachments(rt.call, cur.workspace, input.text, atts), memoryOnly))];
    } catch {
      /* mentions are best effort */
    }
  }

  if (rt.runs.has(convId)) {
    throw new EngineError("busy", "This conversation is still working. Wait for it to finish, or stop it first.");
  }
  if (runStore.get().runs[convId]) setRun(convId, null);

  const startedAt = rt.now();
  const userMsg = appendMessage(convId, {
    id: uid(),
    role: "user",
    content: input.text,
    createdAt: startedAt,
    ...(atts.length ? { attachments: atts } : {}),
    ...(input.via ? { via: input.via } : {}),
  });
  rt.emit({ type: "message:new", convId, msgId: userMsg.id, role: "user" });
  maybeTitle(rt, convId, input.text);

  for (const ref of uniqueModels) touchRecentModel(ref);

  const compareGroup = uid();
  const basePath = getPath(convId);

  // Create sibling assistant messages under the SAME parentId (userMsg.id); first becomes currentLeafId
  const slots: { ref: ModelRef; asst: ChatMessage }[] = uniqueModels.map((ref, idx) => {
    const asst = appendMessage(
      convId,
      {
        id: uid(),
        role: "assistant",
        content: "",
        createdAt: rt.now(),
        parentId: userMsg.id,
        pending: true,
        turnId: userMsg.id,
        compareGroup,
        stats: { ref },
      },
      { setLeaf: idx === 0 },
    );
    rt.emit({ type: "message:new", convId, msgId: asst.id, role: "assistant" });
    streamStore.begin(convId, asst.id);
    return { ref, asst };
  });

  let finish: (status: string) => void = () => undefined;
  const done = new Promise<string>((r) => (finish = r));
  const run: ActiveRun = {
    convId,
    turnId: userMsg.id,
    ctrl: new AbortController(),
    startedAt,
    done,
    finish,
    commands: new Set(),
    kind: "turn",
  };
  rt.runs.set(convId, run);
  setRun(convId, {
    convId,
    status: "running",
    turnId: userMsg.id,
    startedAt,
    step: 1,
    maxSteps: 1,
    activity: `Comparing ${uniqueModels.length} models…`,
  });
  updateConversation(
    convId,
    (c) => {
      const n = { ...c, lastRunAt: startedAt };
      delete n.lastError;
      return n;
    },
    { touch: false },
  );
  rt.emit({ type: "turn:start", convId, turnId: userMsg.id });

  void Promise.all(slots.map(({ ref, asst }) => runCompareSlot(rt, run, basePath, asst, ref))).then(async (results) => {
    rt.runs.delete(convId);
    setRun(convId, null);
    const anyOk = results.some((r) => r.ok);
    const aborted = run.ctrl.signal.aborted || results.every((r) => r.aborted);
    const status: TurnEndStatus = aborted ? "stopped" : anyOk ? "ok" : "error";
    const firstErr = results.find((r) => r.error)?.error;
    if (status === "error" && firstErr) {
      updateConversation(convId, (c) => ({ ...c, lastError: firstErr }), { touch: false });
    }
    const latestConv = getConv(convId);
    if (latestConv && uiStore.get().activeId !== convId) markUnread(convId, true);
    if (status === "ok" && latestConv?.mode === "workspace" && latestConv.workspace) {
      await runTurnEndHooks(rt, { convId, turnId: userMsg.id, workspace: latestConv.workspace, turnStatus: status });
    }
    rt.emit({
      type: "turn:end",
      convId,
      turnId: userMsg.id,
      status,
      ...(status === "error" && firstErr ? { error: firstErr } : {}),
      durationMs: rt.now() - startedAt,
    });
    run.finish(status);
  });

  return { messageId: userMsg.id, compareGroup };
}
