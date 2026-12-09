// runTurn loop and generateOnce (port of v0.3 App.tsx 381–636) on the v1 stores, tree and provider layer.
import type {
  Annotation, ApprovalSource, Artifact, ArtifactType, Attachment, ChatMessage, DecisionResult, EmbeddingResult, GeneratedAudio, GeneratedVideo,
  MessageStats, ModelRef, ReasoningDetail, RerankResult, TokenLogprob, ToolCall, ToolMeta, ToolStatus,
} from "../core/types";
import type { TurnEndStatus } from "../core/engine";
import { uid } from "../core/format";
import { COMPUTER_TOOL, FILE_CHANGE_TOOLS, OBSERVE_ACTIONS, isComputerTool, isLocalTool, isMcpTool, parseArgs, toolTitle } from "../core/toolinfo";
import {
  appendMessage, applyScreenshotRetention, getMessage, getPath, ingestAttachmentData, ingestBytes, ingestDataUrl, ingestToolMeta, markUnread, patchMessage, patchRun, saveDebug, setRun,
  updateConversation, upsertArtifact,
} from "../state/actions";
import { openArtifact } from "../state/ui";
import { artifactStore, mcpStore, runStore, uiStore } from "../state/stores";
import { streamStore } from "../state/stream";
import { toast } from "../ui/registry/toastStore";
import { ProviderError } from "../providers/types";
import { buildPreview, requestApproval } from "./approvals";
import { invalidateHooks, isHooksFilePath, runPostToolHooks, runPreToolHooks, runTurnEndHooks } from "./hooks";
import { formatQuestionAnswers, parseQuestions, requestQuestion } from "./questions";
import { buildRequest, contextLengthOf } from "./request";
import { harnessOn, type ToolSet, type ToolSetOpts } from "./toolset";
import { LOCAL_TOOL_BY_NAME, alwaysKeyFor, executeLocalTool, localNeedsApproval, parseTodos } from "./tools/local";
import { formatMcpResult, mcpCanAlways, mcpNeedsApproval, selectedServers, type McpToolRef } from "./tools/mcp";
import { computerNeedsApproval, computerOpts, executeComputer } from "./tools/computer";
import { executeMemoryTool, isMemoryTool, memoryNeedsApproval } from "./tools/memory";
import { runSubagent } from "./tools/task";
import { invalidateInstructions } from "./system";
import { recordUsage } from "./usage";
import { budgetText } from "./budget";
import { dequeueAll, hasQueued } from "./queue";
import { canAutoCompact, createDoomState, normalizeFileKey, recordDoomCall, shouldAutoCompact, spillOversizedOutput, staleEditHint } from "./contextGuard";
import { errText, getConv, isAbort, settings, type ActiveRun, type Runtime } from "./runtime";

export const CONNECTOR_WAIT_MS = 10_000;
const SNAPSHOT_MS = 2_000;
const MAX_PARALLEL_TASKS = 3;
const MAX_PARALLEL_READS = 6;
const CANCELLED_TEXT = "Cancelled: the user stopped the agent.";
const DENIED_TEXT = "The user denied permission for this action. Don't retry it as-is; adjust your approach or ask the user what they want.";

/* ═════════════════════════ helpers */

/** Id of the turn a new run continues: the nearest user message on the current path (its id), else a fresh id. */
export function turnIdFor(convId: string): string {
  const path = getPath(convId);
  for (let i = path.length - 1; i >= 0; i--) {
    const m = path[i];
    if (m.role === "user" && !m.notice) return m.id;
  }
  return uid();
}

export function providerErrorOf(e: unknown): { message: string; code: string } | null {
  if (e instanceof ProviderError) return { message: e.message, code: e.code };
  if (e && typeof e === "object" && (e as { name?: string }).name === "ProviderError" && typeof (e as { code?: unknown }).code === "string")
    return { message: errText(e), code: (e as { code: string }).code };
  return null;
}

function addNotice(convId: string, text: string, turnId?: string): void {
  try {
    appendMessage(convId, { id: uid(), role: "system", notice: true, content: text, createdAt: Date.now(), ...(turnId ? { turnId } : {}) });
  } catch {
    /* conversation gone */
  }
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

interface NetFetchResponse {
  status: number;
  headers: [string, string][];
  body: string;
  bodyBase64?: string | null;
  body_base64?: string | null;
}

let netIds = 0;

/** data: → blob; https: → fetched through Rust net_fetch (CSP blocks direct loads) → blob. Failures keep the original string. */
export async function ingestImage(rt: Runtime, url: string, memoryOnly: boolean): Promise<string> {
  try {
    if (url.startsWith("data:")) return await ingestDataUrl(url, { thumb: true, memoryOnly });
    if (/^https:\/\//i.test(url)) {
      const r = await rt.call<NetFetchResponse>("net_fetch", {
        req: { id: 0x7e000000 + (++netIds % 0xffffff), method: "GET", url, headers: [], framing: "none", responseType: "base64", idleTimeoutMs: 60_000, connectTimeoutMs: 15_000 },
      });
      const b64 = r?.bodyBase64 ?? r?.body_base64;
      if (r && r.status >= 200 && r.status < 300 && b64) {
        const ct = (r.headers ?? []).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "image/png";
        const mime = ct.split(";")[0].trim().toLowerCase() || "image/png";
        if (mime.startsWith("image/")) return await ingestBytes(b64ToBytes(b64).buffer as ArrayBuffer, mime, { thumb: true, memoryOnly });
      }
    }
  } catch {
    /* keep the original */
  }
  return url;
}

export const MAX_REMOTE_VIDEO_BYTES = 25 * 1024 * 1024;

/** data: → blob; https: → fetched through Rust net_fetch → blob. Failures keep the original ref and preserve all metadata. */
export async function ingestAudio(rt: Runtime, item: GeneratedAudio, memoryOnly: boolean): Promise<GeneratedAudio> {
  const url = item.ref;
  try {
    if (url.startsWith("data:")) {
      const ref = await ingestDataUrl(url, { thumb: false, memoryOnly });
      return { ...item, ref };
    }
    if (/^https:\/\//i.test(url)) {
      const r = await rt.call<NetFetchResponse>("net_fetch", {
        req: { id: 0x7e000000 + (++netIds % 0xffffff), method: "GET", url, headers: [], framing: "none", responseType: "base64", idleTimeoutMs: 60_000, connectTimeoutMs: 15_000 },
      });
      const b64 = r?.bodyBase64 ?? r?.body_base64;
      if (r && r.status >= 200 && r.status < 300 && b64) {
        const ct = ((r.headers ?? []).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "").split(";")[0].trim().toLowerCase();
        if (!ct || ct.startsWith("audio/") || ct === "application/ogg" || ct === "application/octet-stream") {
          const mime = ct.startsWith("audio/") ? ct : item.mime || "audio/mpeg";
          const ref = await ingestBytes(b64ToBytes(b64).buffer as ArrayBuffer, mime, { thumb: false, memoryOnly });
          return { ...item, ref, mime: item.mime || mime };
        }
      }
    }
  } catch {
    /* keep the original */
  }
  return { ...item };
}

/** data: → blob; https: → fetched only when within MAX_REMOTE_VIDEO_BYTES, otherwise falls back cleanly to original URL. */
export async function ingestVideo(rt: Runtime, item: GeneratedVideo, memoryOnly: boolean): Promise<GeneratedVideo> {
  let ref = item.ref;
  let mime = item.mime;
  let posterRef = item.posterRef;
  try {
    if (ref.startsWith("data:")) {
      ref = await ingestDataUrl(ref, { thumb: false, memoryOnly });
    } else if (/^https:\/\//i.test(ref)) {
      const r = await rt.call<NetFetchResponse>("net_fetch", {
        req: { id: 0x7e000000 + (++netIds % 0xffffff), method: "GET", url: ref, headers: [], framing: "none", responseType: "base64", idleTimeoutMs: 120_000, connectTimeoutMs: 15_000 },
      });
      const b64 = r?.bodyBase64 ?? r?.body_base64;
      if (r && r.status >= 200 && r.status < 300 && b64) {
        const clHeader = (r.headers ?? []).find(([k]) => k.toLowerCase() === "content-length")?.[1];
        const declaredLen = clHeader ? Number(clHeader) : NaN;
        const approxBytes = Math.floor((b64.length * 3) / 4);
        const withinLimit = (!Number.isFinite(declaredLen) || declaredLen <= MAX_REMOTE_VIDEO_BYTES) && approxBytes <= MAX_REMOTE_VIDEO_BYTES;
        if (withinLimit) {
          const ct = ((r.headers ?? []).find(([k]) => k.toLowerCase() === "content-type")?.[1] ?? "").split(";")[0].trim().toLowerCase();
          if (!ct || ct.startsWith("video/") || ct === "application/octet-stream") {
            const resolvedMime = ct.startsWith("video/") ? ct : mime || "video/mp4";
            const bytes = b64ToBytes(b64);
            if (bytes.byteLength <= MAX_REMOTE_VIDEO_BYTES) {
              ref = await ingestBytes(bytes.buffer as ArrayBuffer, resolvedMime, { thumb: false, memoryOnly });
              mime = mime || resolvedMime;
            }
          }
        }
      }
    }
  } catch {
    /* keep the original */
  }
  if (posterRef && (posterRef.startsWith("data:") || /^https:\/\//i.test(posterRef))) {
    posterRef = await ingestImage(rt, posterRef, memoryOnly);
  }
  const out: GeneratedVideo = { ...item, ref, mime };
  if (posterRef !== undefined) out.posterRef = posterRef;
  return out;
}

/* ═════════════════════════ generateOnce */

export interface GenerateResult {
  ok: boolean;
  aborted: boolean;
  error?: string;
  msg: ChatMessage;
  ts: ToolSet | null;
}

/** One model call: appends a pending assistant message, streams into streamStore, finalises with stats, debug and usage. */
export async function generateOnce(rt: Runtime, run: ActiveRun, opts: ToolSetOpts = {}): Promise<GenerateResult> {
  const { convId, turnId } = run;
  const signal = run.ctrl.signal;
  const conv = getConv(convId);
  if (!conv) throw new Error("Conversation not found");
  const path = getPath(convId);
  const ref: ModelRef = run.model || conv.model;
  const t0 = rt.now();
  const asst = appendMessage(convId, { id: uid(), role: "assistant", content: "", createdAt: t0, pending: true, turnId, stats: { ref } });
  rt.emit({ type: "message:new", convId, msgId: asst.id, role: "assistant" });
  streamStore.begin(convId, asst.id);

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
  // 2 s snapshots into msgStore through the stream flush hook (§3.2: no timers on the streaming path)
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
    built = await buildRequest(rt, conv, path, { ...opts, model: ref });
  } catch (e) {
    if (signal.aborted || isAbort(e)) {
      const msg = finishStream({ pending: undefined, error: "Stopped", stats: { ...stats, finishReason: "stopped" } });
      return { ok: false, aborted: true, msg, ts: null };
    }
    const pe = providerErrorOf(e);
    const error = pe?.message ?? errText(e);
    const msg = finishStream({ pending: undefined, error, errorCode: pe?.code ?? "invalid_request" });
    return { ok: false, aborted: false, error, msg, ts: null };
  }

  const incognito = !!conv.incognito;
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
    if (empty) return { ok: false, aborted: false, error, msg, ts: built.ts };
    return { ok: true, aborted: false, msg, ts: built.ts };
  } catch (e) {
    const aborted = signal.aborted || isAbort(e);
    const pe = providerErrorOf(e);
    const finalStats: MessageStats = { ...stats, ref: stats.ref ?? ref, durationMs: rt.now() - t0, finishReason: aborted ? "stopped" : stats.finishReason };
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
    if (finalStats.promptTokens !== undefined || finalStats.completionTokens !== undefined) recordUsage(convId, msg, rt.budget);
    return { ok: false, aborted, error, msg, ts: built.ts };
  }
}

/* ═════════════════════════ tool calls */

export interface ToolCallContext {
  run: ActiveRun;
  convId: string;
  /** assistant message containing the call */
  asstMsgId: string;
  tc: ToolCall;
  ts: ToolSet;
  /** the tool message the result goes into (progress for subagents) */
  toolMsgId?: string;
  /** called from a subagent: engine-only side effects (todos, plan, artifacts, nested tasks) are not available */
  sub?: boolean;
  /** per-call abort signal (aborts when either the run or this specific call is stopped) */
  signal?: AbortSignal;
}

export interface ToolOutcome {
  status: ToolStatus;
  text: string;
  images?: string[];
  meta?: ToolMeta;
  /** the turn ends after this call (propose_plan) */
  endTurn?: boolean;
  /** files changed by this call */
  changed?: { root: string; paths: string[] };
  /** computer was used (screenshot retention) */
  computer?: boolean;
  /** cost of nested model calls (subagents) */
  cost?: number;
  costEstimated?: boolean;
}

async function outsidePaths(rt: Runtime, root: string, pathArgs: string[], args: Record<string, unknown>): Promise<string[]> {
  const ps = pathArgs.map((a) => args[a]).filter((v): v is string => typeof v === "string" && !!v.trim());
  if (!ps.length) return [];
  const rs = await rt.call<{ path: string; inside: boolean }[]>("preflight_paths", { root, paths: ps });
  return (Array.isArray(rs) ? rs : []).filter((r) => !r.inside).map((r) => r.path);
}

function modeLabel(mode: string): string {
  return mode === "plan" ? "Plan mode" : mode === "read-only" ? "Read-only mode" : "this permission mode";
}

/** Approval + execution of one call, without creating messages (shared by the turn loop and subagents). */
export async function performToolCall(rt: Runtime, ctx: ToolCallContext): Promise<ToolOutcome> {
  const { run, convId, tc, ts } = ctx;
  const signal = ctx.signal ?? run.ctrl.signal;
  const conv = getConv(convId);
  if (!conv) return { status: "error", text: "The conversation no longer exists." };
  const name = tc.function.name;
  const mode = ts.mode;
  const s = settings();
  const { args, error } = parseArgs(tc.function.arguments);
  if (error) return { status: "error", text: error };
  const alwaysAllow = conv.alwaysAllow ?? [];
  const root = conv.workspace;

  let reason: string | null = null;
  let outside: string[] = [];
  let source: ApprovalSource = { kind: "agent" };
  let canAlways = true;
  let alwaysKey = name;
  let mcpRef: McpToolRef | undefined;

  if (isMcpTool(name)) {
    mcpRef = ts.mcp.get(name);
    if (!mcpRef) return { status: "error", text: `The connector tool ${name} isn't available right now: its server is disconnected, not selected for this chat, or not allowed in ${modeLabel(mode)}.` };
    reason = mcpNeedsApproval(mcpRef, mode, alwaysAllow);
    source = { kind: "mcp", serverId: mcpRef.server.id, serverName: mcpRef.server.name };
    canAlways = mcpCanAlways(mcpRef);
  } else if (isComputerTool(name)) {
    if (!conv.tools?.computer || !ts.computer) return { status: "error", text: "Computer use is turned off for this chat." };
    if ((mode === "plan" || mode === "read-only") && !OBSERVE_ACTIONS.has(String(args.action ?? ""))) return { status: "error", text: `"${String(args.action ?? "")}" isn't allowed in ${modeLabel(mode)}.` };
    reason = computerNeedsApproval(args, mode, alwaysAllow);
    source = { kind: "computer" };
    alwaysKey = COMPUTER_TOOL;
  } else {
    if (!ts.local.has(name) || (ctx.sub && ["todo_write", "propose_plan", "create_artifact", "task", "ask_user"].includes(name)))
      return { status: "error", text: `${name} isn't available ${ts.local.size ? `in ${modeLabel(mode)}` : "in this chat"}.` };
    if (isMemoryTool(name)) reason = memoryNeedsApproval(mode, alwaysAllow, name);
    else if (name !== "task") {
      const spec = LOCAL_TOOL_BY_NAME.get(name);
      if (spec?.pathArgs?.length) {
        if (!root) return { status: "error", text: "No folder is open, so file and command tools are unavailable. Ask the user to open a folder." };
        try {
          outside = await outsidePaths(rt, root, spec.pathArgs, args);
        } catch (e) {
          return { status: "error", text: errText(e) };
        }
      }
      reason = localNeedsApproval(name, args, mode, outside.length > 0, { alwaysAllow, commandAllow: s.commandAllow ?? [] });
      alwaysKey = alwaysKeyFor(name, args);
      canAlways = outside.length === 0;
    }
  }

  if (root && name !== "ask_user") {
    const pre = await runPreToolHooks(rt, { convId, turnId: run.turnId, workspace: root, toolName: name, toolArgs: args });
    if (pre.blocked) {
      return { status: "error", text: pre.message || "Blocked by PreToolUse hook." };
    }
  }
  if (signal.aborted) return { status: "cancelled", text: CANCELLED_TEXT };

  if (reason) {
    await rt.win.show();
    const preview = await buildPreview(rt, conv, name, args, outside);
    const d = await requestApproval(
      rt,
      { convId, msgId: ctx.asstMsgId, callId: tc.id, toolName: name, args, rawArgs: tc.function.arguments, source, reason, outside, preview, canAlways, alwaysKey, mcp: mcpRef },
      signal,
    );
    if (d === "cancelled") return { status: "cancelled", text: CANCELLED_TEXT };
    if (d === "deny") return { status: "denied", text: DENIED_TEXT };
  }
  if (signal.aborted) return { status: "cancelled", text: CANCELLED_TEXT };

  let outcome: ToolOutcome;

  /* ── MCP */
  if (mcpRef) {
    try {
      const r = await rt.call<unknown>("mcp_call", { name: mcpRef.server.id, tool: mcpRef.tool.name, arguments: args, timeoutSeconds: mcpRef.server.timeoutSeconds ?? null });
      const f = formatMcpResult(r);
      const spilled = await spillOversizedOutput(rt.call, { toolName: name, callId: tc.id, text: f.text });
      outcome = { status: f.isError ? "error" : "ok", text: spilled.text, images: f.images.length ? f.images : undefined };
    } catch (e) {
      outcome = { status: "error", text: errText(e) };
    }
  } else if (isComputerTool(name)) {
    /* ── computer */
    try {
      await rt.win.hide(convId);
      if (signal.aborted) outcome = { status: "cancelled", text: CANCELLED_TEXT, computer: true };
      else {
        const r = await executeComputer(rt.call, args, computerOpts(), mode);
        outcome = { status: "ok", text: r.text, images: r.images.length ? r.images : undefined, computer: true };
      }
    } catch (e) {
      const m = errText(e);
      if (m.startsWith("FAILSAFE")) {
        run.ctrl.abort();
        await rt.win.show();
        toast.show({ text: "Computer use stopped: mouse moved to the top-left corner.", tone: "warn" });
        outcome = { status: "cancelled", text: "Stopped: the user moved the mouse to the top-left corner to stop computer use.", computer: true };
      } else {
        outcome = { status: "error", text: m, computer: true };
      }
    }
  } else if (isMemoryTool(name)) {
    /* ── engine-handled local tools */
    outcome = executeMemoryTool(name, args, conv, rt.now());
  } else if (name === "task") {
    outcome = await runSubagent(rt, ctx, args);
  } else if (name === "ask_user") {
    const parsedQ = parseQuestions(args);
    if (parsedQ.error || !parsedQ.questions) {
      return { status: "error", text: parsedQ.error ?? "Invalid questions." };
    }
    await rt.win.show();
    const answers = await requestQuestion(rt, { callId: tc.id, convId, msgId: ctx.asstMsgId, questions: parsedQ.questions }, signal);
    if (answers === null) {
      return {
        status: "cancelled",
        text: signal.aborted ? CANCELLED_TEXT : "Cancelled: the user dismissed the questions without answering.",
      };
    }
    return {
      status: "ok",
      text: formatQuestionAnswers(parsedQ.questions, answers),
      meta: { answers },
    };
  } else if (name === "todo_write") {
    const todos = parseTodos(args);
    updateConversation(convId, (c) => ({ ...c, todos }), { touch: false });
    const done = todos.filter((t) => t.status === "completed").length;
    outcome = { status: "ok", text: `Todo list updated (${done}/${todos.length} done).`, meta: { todos } };
  } else if (name === "propose_plan") {
    const markdown = String(args.markdown ?? args.plan ?? "").trim();
    if (!markdown) outcome = { status: "error", text: "propose_plan needs the plan in `markdown`." };
    else {
      updateConversation(convId, (c) => ({ ...c, plan: { msgId: ctx.asstMsgId, markdown, status: "pending", createdAt: rt.now() } }), { touch: false });
      outcome = { status: "ok", text: "Plan submitted. Stop here and wait for the user to approve or revise it.", endTurn: true };
    }
  } else if (name === "create_artifact") {
    outcome = createArtifact(rt, ctx, args);
  } else if (!root) {
    /* ── Rust-backed local tools */
    outcome = { status: "error", text: "No folder is open." };
  } else {
    const isForegroundCmd = name === "run_command" && !args.background;
    if (name === "run_command") run.commands.add(tc.id);
    if (isForegroundCmd) streamStore.beginTool(tc.id);
    try {
      const r = await executeLocalTool(rt.call, name, args, {
        root,
        callId: tc.id,
        allowOutside: outside.length > 0,
        shell: s.shell ?? null,
        ...(isForegroundCmd
          ? {
              onOutput: (chunk: string) => {
                streamStore.pushTool(tc.id, chunk);
                rt.emit({ type: "tool:output", convId, callId: tc.id, text: chunk });
              },
            }
          : {}),
      });
      let text = r.text;
      if (name === "run_command") {
        text = (await spillOversizedOutput(rt.call, { toolName: name, callId: tc.id, text })).text;
      }
      if (name === "read_file" && typeof args.path === "string" && args.path.trim()) {
        (run.readFiles ??= new Set()).add(normalizeFileKey(args.path, root));
      }
      const out: ToolOutcome = { status: "ok", text, images: r.images?.length ? r.images : undefined, meta: r.meta as ToolMeta | undefined };
      if (name === "run_command" && r.meta) {
        const m = r.meta as Record<string, unknown>;
        out.meta = { ...m, command: String(args.command ?? ""), exitCode: (m.exit_code as number | null | undefined) ?? null, background: !!m.background };
      }
      if (FILE_CHANGE_TOOLS.has(name) || name === "run_command") {
        const meta = (r.meta ?? {}) as Record<string, unknown>;
        const paths =
          name === "move_path"
            ? [String(meta.from ?? args.from ?? ""), String(meta.to ?? args.to ?? "")]
            : name === "run_command"
              ? []
              : [String(meta.path ?? args.path ?? "")];
        out.changed = { root, paths: paths.filter(Boolean) };
        invalidateInstructions(rt, root);
        if (name === "run_command" || paths.some((p) => p && isHooksFilePath(p))) {
          invalidateHooks(rt, root);
        }
      }
      outcome = out;
    } catch (e) {
      let text = errText(e);
      if (name === "run_command") {
        text = (await spillOversizedOutput(rt.call, { toolName: name, callId: tc.id, text })).text;
      } else if (name === "edit_file") {
        const p = typeof args.path === "string" ? args.path : undefined;
        const wasRead = p ? !!run.readFiles?.has(normalizeFileKey(p, root)) : false;
        text += staleEditHint(p, wasRead);
      }
      outcome = { status: "error", text };
    } finally {
      run.commands.delete(tc.id);
    }
  }

  if (outcome.status === "ok" && root && !signal.aborted) {
    const post = await runPostToolHooks(rt, {
      convId,
      turnId: run.turnId,
      workspace: root,
      toolName: name,
      toolArgs: args,
      toolStatus: outcome.status,
      toolOutput: outcome.text,
    });
    if (post.feedback) {
      outcome = { ...outcome, text: `${outcome.text}\n\n[Hook feedback]: ${post.feedback}` };
    }
  }
  return outcome;
}

const ARTIFACT_TYPES: ArtifactType[] = ["html", "svg", "mermaid", "markdown", "code", "react"];

function createArtifact(rt: Runtime, ctx: ToolCallContext, args: Record<string, unknown>): ToolOutcome {
  const type = String(args.type ?? "") as ArtifactType;
  if (!ARTIFACT_TYPES.includes(type)) return { status: "error", text: `type must be one of ${ARTIFACT_TYPES.join(", ")}` };
  const content = String(args.content ?? "");
  if (!content.trim()) return { status: "error", text: "content is empty" };
  const title = String(args.title ?? "").trim() || "Untitled";
  const now = rt.now();
  const version = { content, msgId: ctx.asstMsgId, createdAt: now, ...(typeof args.language === "string" && args.language ? { language: args.language } : {}) };
  const reqId = typeof args.id === "string" ? args.id.trim() : "";
  const existing = reqId ? artifactStore.get().byId[reqId] : undefined;
  let a: Artifact;
  if (existing && existing.convId === ctx.convId) a = { ...existing, title, type, versions: [...existing.versions, version], updatedAt: now };
  else a = { id: reqId && !artifactStore.get().byId[reqId] ? reqId : uid(), convId: ctx.convId, title, type, versions: [version], createdAt: now, updatedAt: now };
  upsertArtifact(a);
  const msg = getMessage(ctx.convId, ctx.asstMsgId);
  const ids = msg?.artifactIds ?? [];
  if (!ids.includes(a.id)) patchMessage(ctx.convId, ctx.asstMsgId, { artifactIds: [...ids, a.id] }, { persist: "idle" });
  // open on a turn's first artifact (never steals composer focus)
  if (settings().artifactsAutoOpen && uiStore.get().activeId === ctx.convId && !ctx.run.openedArtifact) {
    ctx.run.openedArtifact = true;
    openArtifact(a.id, a.versions.length - 1);
  }
  return { status: "ok", text: `Artifact "${title}" ${existing ? `updated to version ${a.versions.length}` : "created"} (id ${a.id}). The user can see it in the Artifacts pane.`, meta: { artifactId: a.id, version: a.versions.length } };
}

interface ToolSlot {
  tc: ToolCall;
  msg: ChatMessage;
  t0: number;
}

function isParallelReadTool(name: string): boolean {
  return LOCAL_TOOL_BY_NAME.get(name)?.kind === "read";
}

function beginToolSlot(rt: Runtime, run: ActiveRun, tc: ToolCall): ToolSlot {
  const { convId, turnId } = run;
  const name = tc.function.name;
  const t0 = rt.now();
  const msg = appendMessage(convId, { id: uid(), role: "tool", toolCallId: tc.id, toolName: name, content: "", createdAt: t0, toolStatus: "running", turnId });
  rt.emit({ type: "message:new", convId, msgId: msg.id, role: "tool" });
  rt.emit({ type: "tool:start", convId, callId: tc.id, toolName: name });
  return { tc, msg, t0 };
}

async function finishToolSlot(
  rt: Runtime,
  run: ActiveRun,
  asst: ChatMessage,
  slot: ToolSlot,
  ts: ToolSet,
): Promise<{ msg: ChatMessage; outcome: ToolOutcome; pausedError?: string }> {
  const { convId, turnId } = run;
  const { tc, msg, t0 } = slot;
  const name = tc.function.name;
  const conv = getConv(convId);
  const memoryOnly = !!conv?.incognito;

  const callCtrl = new AbortController();
  const onRunAbort = () => callCtrl.abort();
  if (run.ctrl.signal.aborted) callCtrl.abort();
  else run.ctrl.signal.addEventListener("abort", onRunAbort, { once: true });
  (run.callCtrls ??= new Map()).set(tc.id, callCtrl);

  let outcome: ToolOutcome;
  try {
    outcome = await performToolCall(rt, { run, convId, asstMsgId: asst.id, tc, ts, toolMsgId: msg.id, signal: callCtrl.signal });
  } catch (e) {
    outcome = { status: callCtrl.signal.aborted ? "cancelled" : "error", text: callCtrl.signal.aborted ? CANCELLED_TEXT : errText(e) };
  } finally {
    run.ctrl.signal.removeEventListener("abort", onRunAbort);
    run.callCtrls?.delete(tc.id);
  }

  let pausedError: string | undefined;
  const parsed = parseArgs(tc.function.arguments);
  const doomArgs = parsed.error ? tc.function.arguments : parsed.args;
  const doom = recordDoomCall((run.doom ??= createDoomState()), { toolName: name, args: doomArgs, status: outcome.status });
  if (doom.kind === "nudge") {
    outcome = { ...outcome, text: `${outcome.text}${doom.message}` };
  } else if (doom.kind === "pause") {
    pausedError = doom.error;
  }

  let toolImages: string[] | undefined;
  if (outcome.images?.length) {
    toolImages = [];
    for (const img of outcome.images) toolImages.push(await ingestImage(rt, img, memoryOnly));
  }
  let meta = outcome.meta;
  if (meta) {
    try {
      meta = await ingestToolMeta(meta, { memoryOnly });
    } catch {
      /* keep the raw meta */
    }
  }
  const patch: Partial<ChatMessage> = { toolStatus: outcome.status, content: outcome.text, toolImages, toolMeta: meta, toolDurationMs: rt.now() - t0 };
  if (outcome.cost !== undefined) patch.stats = { cost: outcome.cost, costEstimated: outcome.costEstimated };
  patchMessage(convId, msg.id, patch, { persist: "now" });
  streamStore.endTool(tc.id);
  rt.emit({ type: "tool:end", convId, callId: tc.id, toolName: name, status: outcome.status });
  rt.emit({ type: "message:done", convId, msgId: msg.id });
  if (outcome.changed && outcome.status === "ok") rt.emit({ type: "files:changed", convId, turnId, root: outcome.changed.root, paths: outcome.changed.paths });
  if (outcome.computer) run.usedComputer = true;
  return { msg: { ...msg, ...patch } as ChatMessage, outcome, pausedError };
}

/** Appends a tool message, performs the call and finalises the message (blobs, snapshots, events). */
export async function runToolCall(rt: Runtime, run: ActiveRun, asst: ChatMessage, tc: ToolCall, ts: ToolSet): Promise<{ msg: ChatMessage; outcome: ToolOutcome }> {
  const slot = beginToolSlot(rt, run, tc);
  const { args } = parseArgs(tc.function.arguments);
  const t = toolTitle(tc.function.name, args);
  patchRun(run.convId, { activity: `${t.verb}${t.target ? ` ${t.target}` : ""}`.slice(0, 160) });
  try {
    const r = await finishToolSlot(rt, run, asst, slot, ts);
    return { msg: r.msg, outcome: r.outcome };
  } finally {
    patchRun(run.convId, { activity: undefined });
  }
}

/**
 * Runs a step's calls in order; consecutive `task` calls (≤ 3) and consecutive local read-only tools (≤ 6)
 * run in parallel. All tool messages in a batch are appended in deterministic order first so the message tree
 * remains strictly linear (`m1 -> m2 -> m3`) with no sibling forks.
 */
async function runCalls(rt: Runtime, run: ActiveRun, asst: ChatMessage, calls: ToolCall[], ts: ToolSet): Promise<{ endTurn: boolean; pausedError?: string }> {
  let endTurn = false;
  let pausedError: string | undefined;
  for (let i = 0; i < calls.length; ) {
    if (run.ctrl.signal.aborted || pausedError) break;
    const firstName = calls[i].function.name;
    const group: ToolCall[] = [];
    if (firstName === "task") {
      while (i < calls.length && calls[i].function.name === "task" && group.length < MAX_PARALLEL_TASKS) group.push(calls[i++]);
    } else if (isParallelReadTool(firstName)) {
      while (i < calls.length && isParallelReadTool(calls[i].function.name) && group.length < MAX_PARALLEL_READS) group.push(calls[i++]);
    } else {
      group.push(calls[i++]);
    }

    const slots = group.map((tc) => beginToolSlot(rt, run, tc));
    if (group.length === 1) {
      const { args } = parseArgs(group[0].function.arguments);
      const t = toolTitle(group[0].function.name, args);
      patchRun(run.convId, { activity: `${t.verb}${t.target ? ` ${t.target}` : ""}`.slice(0, 160) });
    } else {
      const kindLabel = firstName === "task" ? "subagents" : "read tools";
      patchRun(run.convId, { activity: `Running ${group.length} ${kindLabel}…` });
    }

    const outs = await Promise.all(slots.map((slot) => finishToolSlot(rt, run, asst, slot, ts)));
    patchRun(run.convId, { activity: undefined });
    for (const o of outs) {
      if (o.outcome.endTurn) endTurn = true;
      if (o.pausedError && !pausedError) pausedError = o.pausedError;
    }
  }
  return { endTurn, pausedError };
}

/** Tool names the engine executes itself (as opposed to user-defined tools answered by hand). */
export function isEngineTool(name: string): boolean {
  return LOCAL_TOOL_BY_NAME.has(name) || isLocalTool(name) || isMcpTool(name) || isComputerTool(name);
}

/* ═════════════════════════ connectors wait */

/** Waits (≤ 10 s, or until skipConnectorWait) for selected connectors that are still connecting. Returns servers left out. */
export async function waitForConnectors(rt: Runtime, run: ActiveRun): Promise<Set<string>> {
  const conv = getConv(run.convId);
  if (!conv) return new Set();
  const servers = selectedServers(conv.tools?.connectors, settings().mcpServers ?? []);
  const connecting = () => servers.filter((s) => mcpStore.get().states[s.id]?.status === "connecting");
  if (!connecting().length) return new Set();
  const names = connecting().map((s) => s.name);
  patchRun(run.convId, { activity: `Connectors starting… (${names.join(", ")})` });
  rt.skipConnectors.delete(run.convId);
  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsub();
      run.ctrl.signal.removeEventListener("abort", finish);
      rt.connectorWaiters.delete(run.convId);
      resolve();
    };
    const unsub = mcpStore.subscribe(() => {
      if (!connecting().length) finish();
    });
    const timer = setTimeout(finish, CONNECTOR_WAIT_MS);
    run.ctrl.signal.addEventListener("abort", finish, { once: true });
    rt.connectorWaiters.set(run.convId, finish);
    if (!connecting().length) finish();
  });
  patchRun(run.convId, { activity: undefined });
  const left = connecting();
  if (left.length && !run.ctrl.signal.aborted) addNotice(run.convId, `Connectors not ready: ${left.map((s) => s.name).join(", ")}. This turn continues without them.`, run.turnId);
  return new Set(left.map((s) => s.id));
}

async function ingestQueuedAttachments(list: Attachment[], memoryOnly: boolean): Promise<Attachment[]> {
  if (!list.length) return [];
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

/** Soft-injects queued user follow-ups between tool steps so the next generation sees them immediately. */
async function injectQueuedSteering(rt: Runtime, run: ActiveRun): Promise<void> {
  const { convId } = run;
  const items = dequeueAll(rt, convId);
  if (!items.length) return;
  const conv = getConv(convId);
  if (!conv) return;
  const memoryOnly = !!conv.incognito;
  for (const q of items) {
    const atts = await ingestQueuedAttachments(q.attachments ?? [], memoryOnly);
    const msg = appendMessage(convId, {
      id: uid(),
      role: "user",
      content: q.text,
      createdAt: rt.now(),
      ...(atts.length ? { attachments: atts } : {}),
      ...(q.via ? { via: q.via } : {}),
    });
    rt.emit({ type: "message:new", convId, msgId: msg.id, role: "user" });
  }
}

/* ═════════════════════════ runTurn */

export interface TurnOutcome {
  status: TurnEndStatus;
  error?: string;
  pausedReason?: "max-steps" | "budget";
}

/** The generate → tools → generate loop of one turn (the run entry already exists). */
export async function runLoop(rt: Runtime, run: ActiveRun): Promise<TurnOutcome> {
  const { convId } = run;
  const signal = run.ctrl.signal;
  try {
    const conv = getConv(convId);
    if (!conv) return { status: "error", error: "Conversation not found" };
    const s = settings();
    const harness = harnessOn(conv, s);
    const maxSteps = harness ? Math.max(1, s.maxAgentSteps || 50) : 1;
    const skipServers = harness ? await waitForConnectors(rt, run) : new Set<string>();
    if (signal.aborted) return { status: "stopped" };
    for (let step = 0; step < maxSteps; step++) {
      const b = await rt.budget.check();
      if (b?.over) {
        if (b.action === "block") {
          const text = `${budgetText(b)}. Raise the budget in Settings ▸ Usage to continue.`;
          rt.emit({ type: "notice", convId, level: "warn", text });
          return { status: "paused", pausedReason: "budget", error: text };
        }
        if (rt.budget.shouldWarn(b)) {
          const text = `${budgetText(b)}.`;
          rt.emit({ type: "notice", convId, level: "warn", text });
          toast.show({ text, tone: "warn" });
        }
      }
      if (signal.aborted) return { status: "stopped" };
      patchRun(convId, { step: step + 1, status: "running" });
      const g = await generateOnce(rt, run, { skipServers });
      if (g.aborted) return { status: "stopped" };
      if (!g.ok) {
        // Mid-turn auto-compaction trigger (b): context_length error on step > 0
        if (harness && step > 0 && g.msg.errorCode === "context_length" && canAutoCompact(step, run.lastAutoCompactStep)) {
          const { compactInline } = await import("./compact");
          const compacted = await compactInline(rt, run);
          if (signal.aborted) return { status: "stopped" };
          if (compacted) {
            run.lastAutoCompactStep = step;
            step--;
            continue;
          }
        }
        return { status: "error", error: g.error };
      }
      if (!g.ts?.harness) return { status: "ok" };
      const calls = g.msg.toolCalls ?? [];
      if (!calls.length) return { status: "ok" };
      if (!calls.every((c) => isEngineTool(c.function.name))) return { status: "ok" }; // custom tools: the user replies by hand
      const r = await runCalls(rt, run, g.msg, calls, g.ts);
      if (signal.aborted) return { status: "stopped" };
      if (r.pausedError) return { status: "paused", error: r.pausedError };
      if (r.endTurn) return { status: "ok" };

      // Mid-turn auto-compaction trigger (a): promptTokens >= 88% of contextLength after a step with tool calls
      const curConv = getConv(convId);
      const ctxLen = curConv ? contextLengthOf(rt, run.model || curConv.model) : undefined;
      if (shouldAutoCompact(g.msg.stats?.promptTokens, ctxLen) && canAutoCompact(step, run.lastAutoCompactStep)) {
        const { compactInline } = await import("./compact");
        const compacted = await compactInline(rt, run);
        if (signal.aborted) return { status: "stopped" };
        if (compacted) run.lastAutoCompactStep = step;
      }

      if (step === maxSteps - 1) return { status: "paused", pausedReason: "max-steps" };

      // Mid-turn user steering (soft inject): dequeue follow-ups typed during tool execution
      if (hasQueued(convId)) {
        await injectQueuedSteering(rt, run);
        if (signal.aborted) return { status: "stopped" };
      }
    }
    return { status: "ok" };
  } catch (e) {
    if (signal.aborted || isAbort(e)) return { status: "stopped" };
    return { status: "error", error: errText(e) };
  }
}

/** Creates the run entry synchronously (so isRunning is true at once), then runs the loop. Messages must be loaded. */
export function startTurn(rt: Runtime, convId: string, opts: { model?: ModelRef; onEnd?: (o: TurnOutcome) => void } = {}): ActiveRun {
  const existing = rt.runs.get(convId);
  if (existing) return existing;
  const conv = getConv(convId);
  if (!conv) throw new Error("Conversation not found");
  const s = settings();
  const turnId = turnIdFor(convId);
  const startedAt = rt.now();
  let finish: (status: string) => void = () => undefined;
  const done = new Promise<string>((r) => (finish = r));
  const run: ActiveRun = {
    convId,
    turnId,
    ctrl: new AbortController(),
    startedAt,
    done,
    finish,
    commands: new Set(),
    kind: "turn",
    model: opts.model,
    doom: createDoomState(),
    readFiles: new Set(),
  };
  rt.runs.set(convId, run);
  const maxSteps = harnessOn(conv, s) ? Math.max(1, s.maxAgentSteps || 50) : 1;
  setRun(convId, { convId, status: "running", turnId, startedAt, step: 0, maxSteps });
  updateConversation(
    convId,
    (c) => {
      const n = { ...c, lastRunAt: startedAt };
      delete n.lastError;
      return n;
    },
    { touch: false },
  );
  rt.emit({ type: "turn:start", convId, turnId });
  void runLoop(rt, run).then(async (o) => {
    rt.runs.delete(convId);
    await rt.win.show(convId);
    const cur = runStore.get().runs[convId];
    if (o.status === "paused" && cur) setRun(convId, { ...cur, status: "paused", pausedReason: o.pausedReason, activity: undefined, ...(o.error ? { error: o.error } : {}) });
    else setRun(convId, null);
    if (o.status === "error" && o.error) updateConversation(convId, (c) => ({ ...c, lastError: o.error }), { touch: false });
    if (run.usedComputer) void applyScreenshotRetention(convId).catch(() => undefined);
    const latestConv = getConv(convId);
    if (latestConv && uiStore.get().activeId !== convId) markUnread(convId, true);
    if (o.status === "ok" && latestConv?.mode === "workspace" && latestConv.workspace) {
      await runTurnEndHooks(rt, { convId, turnId, workspace: latestConv.workspace, turnStatus: o.status });
    }
    rt.emit({ type: "turn:end", convId, turnId, status: o.status, ...(o.error ? { error: o.error } : {}), durationMs: rt.now() - startedAt });
    run.finish(o.status);
    opts.onEnd?.(o);
  });
  return run;
}
