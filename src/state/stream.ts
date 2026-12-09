// Live buffers for streaming messages (§3.2): O(1) appends, one notification per flush.
// Flush = requestAnimationFrame while the document is visible, a MessageChannel macrotask while hidden
// (rAF doesn't run when minimized / in the tray). No timers on this path. No hooks here (§0.1 rule 10).
import type {
  Annotation, DecisionResult, EmbeddingResult, GeneratedAudio, GeneratedVideo, ReasoningDetail, RerankResult, StreamDelta, TokenLogprob, ToolCall,
} from "../core/types";

export interface LiveMessage {
  convId: string;
  msgId: string;
  content: string;
  reasoning: string;
  reasoningDetails: ReasoningDetail[];
  toolCalls: ToolCall[];
  images: string[];
  audio: GeneratedAudio[];
  videos: GeneratedVideo[];
  decision?: DecisionResult;
  embedding?: EmbeddingResult;
  rerank?: RerankResult;
  annotations: Annotation[];
  logprobs: TokenLogprob[];
  /** provider status line ("Searching the web…") */
  status?: string;
  startedAt: number;
  firstTokenAt?: number;
  version: number;
}

interface Buffer {
  convId: string;
  msgId: string;
  content: string;
  reasoning: string;
  reasoningDetails: ReasoningDetail[];
  toolCalls: ToolCall[];
  images: string[];
  audio: GeneratedAudio[];
  videos: GeneratedVideo[];
  decision?: DecisionResult;
  embedding?: EmbeddingResult;
  rerank?: RerankResult;
  annotations: Annotation[];
  logprobs: TokenLogprob[];
  status?: string;
  startedAt: number;
  firstTokenAt?: number;
  version: number;
  /** arrays changed since the last snapshot (copied lazily) */
  dirtyArrays: boolean;
  /** last built snapshot; valid while `fresh` */
  snap: LiveMessage | null;
  fresh: boolean;
}

const buffers = new Map<string, Buffer>();
const subs = new Map<string, Set<() => void>>();
const anySubs = new Set<(ids: string[]) => void>();
const flushSubs = new Set<() => void>();
const changed = new Set<string>();

export const TOOL_OUTPUT_CAP = 120 * 1024;
const toolBuffers = new Map<string, string>();
const toolSubs = new Map<string, Set<() => void>>();
const toolChanged = new Set<string>();

type Mode = "raf" | "channel";
let pending: Mode | null = null;
let rafHandle: number | null = null;
let channel: MessageChannel | null = null;
let visListener = false;

function visible(): boolean {
  const d = (globalThis as { document?: { visibilityState?: string } }).document;
  return !!d && d.visibilityState === "visible";
}

function ensureChannel(): MessageChannel | null {
  if (channel) return channel;
  const MC = (globalThis as { MessageChannel?: typeof MessageChannel }).MessageChannel;
  if (!MC) return null;
  channel = new MC();
  channel.port1.onmessage = () => {
    if (pending === "channel") flush();
  };
  // Node (tests): don't keep the event loop alive for an idle port
  (channel.port1 as unknown as { unref?: () => void }).unref?.();
  return channel;
}

function ensureVisibilityListener(): void {
  if (visListener) return;
  const d = (globalThis as { document?: Document }).document;
  if (!d || typeof d.addEventListener !== "function") return;
  visListener = true;
  d.addEventListener("visibilitychange", () => {
    // a rAF flush scheduled while visible would stall once hidden: move it to the channel
    if (pending === "raf" && !visible()) {
      const caf = (globalThis as { cancelAnimationFrame?: (h: number) => void }).cancelAnimationFrame;
      if (rafHandle !== null && caf) caf(rafHandle);
      rafHandle = null;
      pending = null;
      schedule();
    }
  });
}

function schedule(): void {
  if (pending) return;
  ensureVisibilityListener();
  const raf = (globalThis as { requestAnimationFrame?: (cb: () => void) => number }).requestAnimationFrame;
  if (visible() && typeof raf === "function") {
    pending = "raf";
    rafHandle = raf(() => {
      rafHandle = null;
      if (pending === "raf") flush();
    });
    return;
  }
  const ch = ensureChannel();
  if (ch) {
    pending = "channel";
    ch.port2.postMessage(0);
    return;
  }
  // no rAF and no MessageChannel: flush synchronously on the next microtask
  pending = "channel";
  queueMicrotask(() => {
    if (pending === "channel") flush();
  });
}

function flush(): void {
  pending = null;
  if (!changed.size && !toolChanged.size) {
    for (const f of [...flushSubs]) safe(f);
    return;
  }
  if (changed.size) {
    const ids = [...changed];
    changed.clear();
    for (const id of ids) {
      const set = subs.get(id);
      if (set) for (const f of [...set]) safe(f);
    }
    for (const f of [...anySubs]) safe(() => f(ids));
  }
  if (toolChanged.size) {
    const tids = [...toolChanged];
    toolChanged.clear();
    for (const id of tids) {
      const set = toolSubs.get(id);
      if (set) for (const f of [...set]) safe(f);
    }
  }
  for (const f of [...flushSubs]) safe(f);
}

function safe(f: () => void): void {
  try {
    f();
  } catch (e) {
    console.error("RouterChat: stream listener failed", e);
  }
}

function touch(b: Buffer): void {
  b.version++;
  b.fresh = false;
  changed.add(b.msgId);
  schedule();
}

function snapshot(b: Buffer): LiveMessage {
  if (b.fresh && b.snap) return b.snap;
  const prev = b.snap;
  const s: LiveMessage = {
    convId: b.convId,
    msgId: b.msgId,
    content: b.content,
    reasoning: b.reasoning,
    reasoningDetails: b.dirtyArrays || !prev ? b.reasoningDetails.slice() : prev.reasoningDetails,
    toolCalls: b.toolCalls,
    images: b.dirtyArrays || !prev ? b.images.slice() : prev.images,
    audio: b.dirtyArrays || !prev ? b.audio.slice() : prev.audio,
    videos: b.dirtyArrays || !prev ? b.videos.slice() : prev.videos,
    annotations: b.dirtyArrays || !prev ? b.annotations.slice() : prev.annotations,
    logprobs: b.dirtyArrays || !prev ? b.logprobs.slice() : prev.logprobs,
    startedAt: b.startedAt,
    version: b.version,
  };
  if (b.decision !== undefined) s.decision = b.decision;
  if (b.embedding !== undefined) s.embedding = b.embedding;
  if (b.rerank !== undefined) s.rerank = b.rerank;
  if (b.status !== undefined) s.status = b.status;
  if (b.firstTokenAt !== undefined) s.firstTokenAt = b.firstTokenAt;
  b.dirtyArrays = false;
  b.snap = s;
  b.fresh = true;
  return s;
}

export const streamStore = {
  begin(convId: string, msgId: string): void {
    buffers.set(msgId, {
      convId,
      msgId,
      content: "",
      reasoning: "",
      reasoningDetails: [],
      toolCalls: [],
      images: [],
      audio: [],
      videos: [],
      annotations: [],
      logprobs: [],
      startedAt: Date.now(),
      version: 0,
      dirtyArrays: true,
      snap: null,
      fresh: false,
    });
    const b = buffers.get(msgId) as Buffer;
    touch(b);
  },
  /** O(1) append; schedules one flush (rAF when visible, MessageChannel when hidden). */
  push(msgId: string, d: StreamDelta): void {
    const b = buffers.get(msgId);
    if (!b) return;
    const hasOutput = !!(
      d.content ||
      d.reasoning ||
      d.toolCalls?.length ||
      d.images?.length ||
      d.audio?.length ||
      d.videos?.length ||
      d.decision ||
      d.embedding ||
      d.rerank
    );
    if (hasOutput && b.firstTokenAt === undefined) b.firstTokenAt = Date.now();
    if (d.content) b.content += d.content;
    if (d.reasoning) b.reasoning += d.reasoning;
    if (d.toolCalls) b.toolCalls = d.toolCalls;
    if (d.reasoningDetails?.length) {
      for (const x of d.reasoningDetails) b.reasoningDetails.push(x);
      b.dirtyArrays = true;
    }
    if (d.images?.length) {
      for (const x of d.images) b.images.push(x);
      b.dirtyArrays = true;
    }
    if (d.audio?.length) {
      for (const x of d.audio) b.audio.push(x);
      b.dirtyArrays = true;
    }
    if (d.videos?.length) {
      for (const x of d.videos) b.videos.push(x);
      b.dirtyArrays = true;
    }
    if (d.decision !== undefined) b.decision = d.decision;
    if (d.embedding !== undefined) b.embedding = d.embedding;
    if (d.rerank !== undefined) b.rerank = d.rerank;
    if (d.annotations?.length) {
      for (const x of d.annotations) b.annotations.push(x);
      b.dirtyArrays = true;
    }
    if (d.logprobs?.length) {
      for (const x of d.logprobs) b.logprobs.push(x);
      b.dirtyArrays = true;
    }
    if (b.status !== undefined && hasOutput) b.status = undefined;
    touch(b);
  },
  status(msgId: string, text: string): void {
    const b = buffers.get(msgId);
    if (!b) return;
    b.status = text || undefined;
    touch(b);
  },
  /** Latest state, including pushes not yet flushed (a new object whenever the version changed). */
  get(msgId: string): LiveMessage | undefined {
    const b = buffers.get(msgId);
    return b ? snapshot(b) : undefined;
  },
  /** Removes the buffer after the final message is in msgStore. */
  end(msgId: string): void {
    if (!buffers.delete(msgId)) return;
    changed.add(msgId);
    schedule();
  },
  subscribe(msgId: string, fn: () => void): () => void {
    let set = subs.get(msgId);
    if (!set) subs.set(msgId, (set = new Set()));
    set.add(fn);
    return () => {
      const s = subs.get(msgId);
      if (!s) return;
      s.delete(fn);
      if (!s.size) subs.delete(msgId);
    };
  },
  /** remote/quick taps; called once per flush with the msgIds that changed */
  onAny(fn: (msgIds: string[]) => void): () => void {
    anySubs.add(fn);
    return () => {
      anySubs.delete(fn);
    };
  },
  /** called once per flush (engine uses it for the 2 s snapshot check) */
  onFlush(fn: () => void): () => void {
    flushSubs.add(fn);
    return () => {
      flushSubs.delete(fn);
    };
  },
  /** msgIds with a live buffer (for diagnostics and the remote resume ring). */
  activeIds(): string[] {
    return [...buffers.keys()];
  },
  /* ───────────── live tool stdout buffers (capped at 120 KB per call, tail-preserving) */
  beginTool(callId: string): void {
    toolBuffers.set(callId, "");
    toolChanged.add(callId);
    schedule();
  },
  pushTool(callId: string, chunk: string): void {
    if (!chunk) return;
    let next = (toolBuffers.get(callId) ?? "") + chunk;
    if (next.length > TOOL_OUTPUT_CAP) next = next.slice(next.length - TOOL_OUTPUT_CAP);
    toolBuffers.set(callId, next);
    toolChanged.add(callId);
    schedule();
  },
  endTool(callId: string): void {
    if (!toolBuffers.delete(callId)) return;
    toolChanged.add(callId);
    schedule();
  },
  getTool(callId: string): string {
    return toolBuffers.get(callId) ?? "";
  },
  subscribeTool(callId: string, fn: () => void): () => void {
    let set = toolSubs.get(callId);
    if (!set) toolSubs.set(callId, (set = new Set()));
    set.add(fn);
    return () => {
      const s = toolSubs.get(callId);
      if (!s) return;
      s.delete(fn);
      if (!s.size) toolSubs.delete(callId);
    };
  },
};

/** Test helper: drop all buffers, listeners and the scheduled flush state. */
export function __resetStream(): void {
  buffers.clear();
  subs.clear();
  anySubs.clear();
  flushSubs.clear();
  changed.clear();
  toolBuffers.clear();
  toolSubs.clear();
  toolChanged.clear();
  pending = null;
  rafHandle = null;
  if (channel) {
    channel.port1.onmessage = null;
    channel.port1.close();
    channel = null;
  }
  visListener = false;
}
