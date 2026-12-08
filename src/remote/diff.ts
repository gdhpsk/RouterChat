// Pure wire mapping and diff engine for the remote bridge (remote-control.md §5.5, §5.6; SPEC §4.9).
// No store, Tauri or React imports: everything comes in as plain snapshots so vitest can drive it.
import type {
  AgentMode,
  Assistant,
  ChatMessage,
  Conversation,
  PendingApproval,
  PendingQuestion,
  RunState,
  Settings,
  ToolCall,
} from "../core/types";
import { AGENT_MODES, MODE_INFO } from "../core/toolinfo";
import { childIndex, pathTo } from "../core/tree";
import type { ApprovalInfo, ConvDetail, ConvStatusText, ConvSummary, PublicSettings, QuestionInfo, RAttachment, RMessage, RToolCall, RemoteEvent } from "./protocol";

/* ───────────────────────── limits for the wire (§5.5) */

export const WIRE = {
  /** tool output in conv.get / msg.upsert */
  toolContent: 16 * 1024,
  /** user / assistant text outside msg.full */
  content: 64 * 1024,
  reasoning: 32 * 1024,
  toolArgs: 8 * 1024,
  approvalArgs: 16 * 1024,
  /** msg.full cap */
  full: 2 * 1024 * 1024,
  textPreview: 2 * 1024,
  preview: 140,
  annotations: 20,
} as const;

/* ───────────────────────── context shared by summaries */

/** Everything a ConvSummary needs besides the conversation itself. Compared by identity between snapshots. */
export interface SummaryContext {
  assistants: Record<string, { name: string; emoji: string }>;
  projects: Record<string, { name: string }>;
  /** ids of enabled MCP servers */
  mcpEnabled: readonly string[];
  defaultAgentMode: AgentMode;
}

/** The live (not yet snapshotted) part of a streaming message (streamStore.get). */
export interface LiveLike {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
}

export interface MessagesEntry {
  byId: Record<string, ChatMessage>;
  status: "loading" | "ready" | "error";
}

export interface RemoteSnapshot {
  convs: Record<string, Conversation>;
  msgs: Record<string, MessagesEntry | undefined>;
  runs: Record<string, RunState>;
  approvals: Record<string, PendingApproval>;
  questions?: Record<string, PendingQuestion>;
  ctx: SummaryContext;
  /** live buffer lookup for pending messages */
  live?: (msgId: string) => LiveLike | undefined;
}

/* ───────────────────────── small helpers */

function baseName(path: string): string {
  const t = path.replace(/[\\/]+$/, "");
  const i = Math.max(t.lastIndexOf("\\"), t.lastIndexOf("/"));
  const n = i >= 0 ? t.slice(i + 1) : t;
  return n || t || path;
}

function cap(s: string, max: number): { text: string; cut: boolean } {
  if (s.length <= max) return { text: s, cut: false };
  // don't split a surrogate pair
  let end = max;
  const c = s.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return { text: s.slice(0, end), cut: true };
}

export function isRunning(r: RunState | undefined): boolean {
  return !!r && (r.status === "running" || r.status === "waiting");
}

function blobUrl(convId: string, msgId: string, slot: "img" | "tool" | "att", i: number): string {
  return `/api/blob/${encodeURIComponent(convId)}/${encodeURIComponent(msgId)}/${slot}/${i}`;
}

/** Only BlobRefs and data: URLs can be served by blob.get (https images are blocked by the phone's CSP). */
function servable(ref: string | undefined): boolean {
  return !!ref && (ref.startsWith("rcblob:") || ref.startsWith("data:"));
}

function connectorCount(c: Conversation, ctx: SummaryContext): number {
  const t = c.tools?.connectors;
  if (t === "all") return ctx.mcpEnabled.length;
  if (!Array.isArray(t)) return 0;
  let n = 0;
  for (const id of t) if (ctx.mcpEnabled.includes(id)) n++;
  return n;
}

/** Mirrors P01 `statusOf` (selectors.ts) without importing the stores. */
export function statusFor(c: Conversation, run: RunState | undefined, pendingApprovals: number, pendingQuestions = 0): ConvStatusText {
  if (pendingApprovals > 0 || pendingQuestions > 0 || c.plan?.status === "pending") return "needs-you";
  if (isRunning(run)) return "running";
  if (run?.status === "error") return "error";
  if (c.unread) return "unread";
  if (!run && c.lastError) return "error";
  return "idle";
}

export function approvalCounts(approvals: Record<string, PendingApproval>): Map<string, number> {
  const m = new Map<string, number>();
  for (const k in approvals) {
    const id = approvals[k].convId;
    m.set(id, (m.get(id) ?? 0) + 1);
  }
  return m;
}

export function questionCounts(questions: Record<string, PendingQuestion> | undefined): Map<string, number> {
  const m = new Map<string, number>();
  if (!questions) return m;
  for (const k in questions) {
    const id = questions[k].convId;
    m.set(id, (m.get(id) ?? 0) + 1);
  }
  return m;
}

/* ───────────────────────── summaries */

export function summarize(c: Conversation, ctx: SummaryContext, run?: RunState, pendingApprovals = 0, pendingQuestions = 0): ConvSummary {
  const s: ConvSummary = {
    id: c.id,
    title: c.title,
    model: c.model,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    pinned: !!c.pinned,
    mode: c.mode,
    tools: { web: !!c.tools?.web, computer: !!c.tools?.computer, connectors: connectorCount(c, ctx) },
    messageCount: c.messageCount,
    running: isRunning(run),
    pendingApprovals,
    status: statusFor(c, run, pendingApprovals, pendingQuestions),
    preview: cap(c.preview ?? "", WIRE.preview).text,
    cost: Number.isFinite(c.totalCost) ? c.totalCost : 0,
  };
  if (c.archived) s.archived = true;
  if (c.workspace) s.workspace = { path: c.workspace, name: baseName(c.workspace) };
  if (c.mode === "workspace" || c.agentMode) s.agentMode = c.agentMode ?? ctx.defaultAgentMode;
  if (c.projectId) {
    const p = ctx.projects[c.projectId];
    if (p) s.projectName = p.name;
  }
  if (c.assistantId) {
    const a = ctx.assistants[c.assistantId];
    if (a) s.assistant = { name: a.name, emoji: a.emoji };
  }
  return s;
}

export function detail(c: Conversation, ctx: SummaryContext, run?: RunState, pendingApprovals = 0, pendingQuestions = 0): ConvDetail {
  const d: ConvDetail = {
    ...summarize(c, ctx, run, pendingApprovals, pendingQuestions),
    hasSystemPrompt: !!c.systemPrompt?.trim(),
    todos: c.todos ?? [],
    alwaysAllow: c.alwaysAllow ?? [],
  };
  if (c.plan) d.plan = { markdown: c.plan.markdown, status: c.plan.status };
  return d;
}

export function questionInfo(q: PendingQuestion, convTitle: string): QuestionInfo {
  return {
    callId: q.callId,
    convId: q.convId,
    convTitle,
    questions: q.questions,
    createdAt: q.createdAt,
  };
}

export function approvalInfo(a: PendingApproval, convTitle: string): ApprovalInfo {
  const args = cap(a.args ?? "", WIRE.approvalArgs);
  const out: ApprovalInfo = {
    callId: a.callId,
    convId: a.convId,
    convTitle,
    toolName: a.toolName,
    title: a.title,
    reason: a.reason,
    risk: a.risk,
    outside: a.outside ?? [],
    args: args.text,
    canAlways: a.canAlways,
    createdAt: a.createdAt,
  };
  if (args.cut) out.argsTruncated = true;
  return out;
}

/* ───────────────────────── messages (§5.5) */

export interface SanitizeOptions {
  /** conversation id for blob URLs (defaults to msg.convId) */
  convId?: string;
  siblings?: { index: number; count: number };
  /** live buffer of a pending message */
  live?: LiveLike;
  /** msg.full: no per-field caps except the 2 MiB total */
  full?: boolean;
}

function wireToolCalls(calls: ToolCall[], full: boolean): RToolCall[] {
  return calls.map((tc) => {
    const a = cap(tc.function?.arguments ?? "", full ? WIRE.full : WIRE.toolArgs);
    const r: RToolCall = { id: tc.id, name: tc.function?.name ?? "", arguments: a.text };
    if (a.cut) r.truncated = true;
    return r;
  });
}

/**
 * Wire form of a message: drops debug/logprobs/reasoningDetails, turns images and attachments into blob URLs
 * (no base64 over the WebSocket), caps tool output (16 KB) and tool-call arguments (8 KB), reduces toolMeta and stats.
 */
export function sanitizeMessage(m: ChatMessage, rev: number, opts: SanitizeOptions = {}): RMessage {
  const convId = opts.convId ?? m.convId;
  const full = !!opts.full;
  const live = m.pending ? opts.live : undefined;
  let truncated = false;
  const contentSrc = live ? live.content : m.content ?? "";
  // a pending message is never cut: deltas are applied by offset on the phone
  const contentCap = full ? WIRE.full : m.pending ? Infinity : m.role === "tool" ? WIRE.toolContent : WIRE.content;
  const content = cap(contentSrc, contentCap);
  truncated ||= content.cut;
  const r: RMessage = {
    id: m.id,
    rev,
    role: m.role,
    createdAt: m.createdAt,
    parentId: m.parentId ?? null,
    content: content.text,
  };
  if (m.turnId) r.turnId = m.turnId;
  if (opts.siblings && opts.siblings.count > 1) r.siblings = { index: opts.siblings.index, count: opts.siblings.count };
  const reasoningSrc = live ? live.reasoning : m.reasoning;
  if (reasoningSrc) {
    const rs = cap(reasoningSrc, full ? WIRE.full : m.pending ? Infinity : WIRE.reasoning);
    r.reasoning = rs.text;
    truncated ||= rs.cut;
  }
  if (m.pending) r.pending = true;
  if (m.error) r.error = m.error;
  const calls = live && live.toolCalls.length ? live.toolCalls : m.toolCalls;
  if (calls?.length) {
    r.toolCalls = wireToolCalls(calls, full);
    if (r.toolCalls.some((t) => t.truncated)) truncated = true;
  }
  if (m.toolCallId) r.toolCallId = m.toolCallId;
  if (m.toolName) r.toolName = m.toolName;
  if (m.toolStatus) r.toolStatus = m.toolStatus;
  if (typeof m.toolDurationMs === "number") r.toolDurationMs = m.toolDurationMs;
  if (m.toolMeta) {
    const tm: NonNullable<RMessage["toolMeta"]> = {};
    if (typeof m.toolMeta.path === "string") tm.path = m.toolMeta.path;
    if (typeof m.toolMeta.from === "string") tm.from = m.toolMeta.from;
    if (typeof m.toolMeta.to === "string") tm.to = m.toolMeta.to;
    if (typeof m.toolMeta.created === "boolean") tm.created = m.toolMeta.created;
    if (Object.keys(tm).length) r.toolMeta = tm;
  }
  if (m.undone) r.undone = true;
  if (m.summary) r.summary = true;
  if (m.notice) r.notice = true;
  if (m.attachments?.length) {
    r.attachments = m.attachments.map((a, i) => {
      const w: RAttachment = { kind: a.kind, name: a.name, size: a.size };
      if (a.kind === "text") {
        if (a.text) w.preview = cap(a.text, WIRE.textPreview).text;
      } else if (servable(a.dataUrl) || servable(a.thumbRef)) {
        w.blob = blobUrl(convId, m.id, "att", i);
      }
      return w;
    });
  }
  const imgs = (m.images ?? []).map((ref, i) => (servable(ref) ? blobUrl(convId, m.id, "img", i) : null)).filter((x): x is string => !!x);
  if (imgs.length) r.images = imgs;
  const timgs = (m.toolImages ?? []).map((ref, i) => (servable(ref) ? blobUrl(convId, m.id, "tool", i) : null)).filter((x): x is string => !!x);
  if (timgs.length) r.toolImages = timgs;
  if (m.annotations?.length) {
    const anns: { url: string; title?: string }[] = [];
    for (const a of m.annotations) {
      const u = a.url_citation?.url;
      if (typeof u !== "string" || !/^https?:\/\//i.test(u) || anns.some((x) => x.url === u)) continue;
      const item: { url: string; title?: string } = { url: u };
      if (a.url_citation?.title) item.title = a.url_citation.title;
      anns.push(item);
      if (anns.length >= WIRE.annotations) break;
    }
    if (anns.length) r.annotations = anns;
  }
  if (m.stats) {
    const s = m.stats;
    const st: NonNullable<RMessage["stats"]> = {};
    const model = s.ref ?? s.model;
    if (model) st.model = model;
    if (s.provider) st.provider = s.provider;
    if (typeof s.promptTokens === "number") st.promptTokens = s.promptTokens;
    if (typeof s.completionTokens === "number") st.completionTokens = s.completionTokens;
    if (typeof s.reasoningTokens === "number") st.reasoningTokens = s.reasoningTokens;
    if (typeof s.cost === "number") st.cost = s.cost;
    if (typeof s.durationMs === "number") st.durationMs = s.durationMs;
    if (typeof s.ttftMs === "number") st.ttftMs = s.ttftMs;
    if (s.finishReason) st.finishReason = s.finishReason;
    if (Object.keys(st).length) r.stats = st;
  }
  if (m.via) r.via = { deviceId: m.via.deviceId, deviceName: m.via.deviceName };
  if (truncated) r.truncated = true;
  return r;
}

/** Sibling positions for many messages of one conversation (one pass over the tree). */
export function siblingLookup(byId: Record<string, ChatMessage>): (m: ChatMessage) => { index: number; count: number } | undefined {
  let idx: Map<string, ChatMessage[]> | null = null;
  return (m) => {
    if (!idx) idx = childIndex(byId);
    const list = idx.get(m.parentId ?? "") ?? [];
    if (list.length < 2) return undefined;
    return { index: Math.max(0, list.findIndex((x) => x.id === m.id)), count: list.length };
  };
}

/* ───────────────────────── public settings (whitelist) */

export interface PublicSettingsExtra {
  assistants?: Array<Pick<Assistant, "id" | "name" | "emoji">>;
  /** resolved "system" theme */
  dark?: boolean;
}

/** Whitelisted settings for remote clients: never keys, headers, MCP config, providers or remote config. */
export function publicSettings(s: Settings, extra: PublicSettingsExtra = {}): PublicSettings {
  const theme: "dark" | "light" = s.theme === "system" ? (extra.dark === false ? "light" : "dark") : s.theme === "light" ? "light" : "dark";
  const ws = [...(s.workspaces ?? [])]
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
    .slice(0, 50)
    .map((w) => ({ path: String(w.path), name: String(w.name || baseName(w.path)) }));
  return {
    defaultModel: String(s.defaultModels?.chat ?? ""),
    defaultModels: { chat: String(s.defaultModels?.chat ?? ""), workspace: String(s.defaultModels?.workspace ?? "") },
    favorites: (s.favorites ?? []).slice(0, 50).map(String),
    defaultAgentMode: AGENT_MODES.includes(s.defaultAgentMode) ? s.defaultAgentMode : "ask",
    theme,
    sendOnEnter: !!s.sendOnEnter,
    maxAgentSteps: Number(s.maxAgentSteps) || 0,
    agentModes: AGENT_MODES.map((id) => ({ id, label: MODE_INFO[id].label, hint: MODE_INFO[id].hint })),
    assistants: (extra.assistants ?? []).slice(0, 100).map((a) => ({ id: String(a.id), name: String(a.name), emoji: String(a.emoji ?? "") })),
    workspaces: ws,
  };
}

/* ───────────────────────── diff memory */

interface PathMemo {
  byId: Record<string, ChatMessage>;
  leaf: string | null;
  ids: string[];
  refs: Map<string, ChatMessage>;
}

interface DetailMemo {
  full: string;
  rest: string;
}

export interface DiffMemory {
  /** first rev of every message in this bridge session (epoch ms, so revs never go backwards across reloads) */
  revBase: number;
  revs: Map<string, number>;
  /** last emitted message state per conversation (kept for a while after unsubscribe, LRU) */
  paths: Map<string, PathMemo>;
  details: Map<string, DetailMemo>;
  /** approval outcomes reported by engine "approval:remove" events, consumed by the next diff */
  outcomes: Map<string, { outcome: "once" | "always" | "deny" | "cancelled"; by: string }>;
  /** question outcomes reported by engine "question:remove" events, consumed by the next diff */
  questionOutcomes: Map<string, { cancelled: boolean; by?: string }>;
  /** subscriptions of the previous diff */
  subs: Set<string>;
}

const MAX_REVS = 50_000;
const MAX_MEMOS = 32;

export function createDiffMemory(revBase: number = Date.now()): DiffMemory {
  return { revBase, revs: new Map(), paths: new Map(), details: new Map(), outcomes: new Map(), questionOutcomes: new Map(), subs: new Set() };
}

export function currentRev(mem: DiffMemory, msgId: string): number {
  return mem.revs.get(msgId) ?? mem.revBase;
}

function bumpRev(mem: DiffMemory, msgId: string): number {
  const r = currentRev(mem, msgId) + 1;
  mem.revs.delete(msgId);
  mem.revs.set(msgId, r);
  if (mem.revs.size > MAX_REVS) {
    const oldest = mem.revs.keys().next().value;
    if (oldest !== undefined) mem.revs.delete(oldest);
  }
  return r;
}

function lruSet<V>(map: Map<string, V>, key: string, value: V, keep: ReadonlySet<string>): void {
  map.delete(key);
  map.set(key, value);
  if (map.size <= MAX_MEMOS) return;
  for (const k of map.keys()) {
    if (map.size <= MAX_MEMOS) break;
    if (!keep.has(k)) map.delete(k);
  }
}

/** Fields that change while a message streams (covered by msg.delta). */
const STREAM_FIELDS = new Set(["content", "reasoning", "reasoningDetails", "toolCalls", "images", "annotations", "logprobs"]);

/** A pending message changed only in streamed fields → no upsert (the delta tap already sent it). */
export function streamOnlyChange(a: ChatMessage, b: ChatMessage): boolean {
  if (!a.pending || !b.pending) return false;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) {
    if (STREAM_FIELDS.has(k)) continue;
    if (!Object.is((a as unknown as Record<string, unknown>)[k], (b as unknown as Record<string, unknown>)[k])) return false;
  }
  return true;
}

/* ───────────────────────── diff */

type Outcome = "once" | "always" | "deny" | "cancelled";

/**
 * Events that turn `prev` into `next` for remote clients.
 * - all clients: conv.upsert / conv.remove (summary changed), run.state, approval.add / approval.remove
 * - subscribed conversations only: conv.detail / todos, msg.upsert (append-only path changes; rev+1), msg.reset (edit,
 *   branch, clear, compaction, delete). Pending messages that changed only in streamed fields produce nothing.
 * Incognito conversations are never sent. `mem` carries revs and per-conversation baselines between calls.
 */
export function diffState(prev: RemoteSnapshot, next: RemoteSnapshot, subs: ReadonlySet<string>, mem: DiffMemory = createDiffMemory()): RemoteEvent[] {
  const events: RemoteEvent[] = [];
  const visible = (c: Conversation | undefined): c is Conversation => !!c && !c.incognito;

  const convsChanged = prev.convs !== next.convs;
  const runsChanged = prev.runs !== next.runs;
  const apprChanged = prev.approvals !== next.approvals;
  const prevQ = prev.questions ?? {};
  const nextQ = next.questions ?? {};
  const questChanged = prevQ !== nextQ;
  const ctxChanged = prev.ctx !== next.ctx;
  const candidates = new Set<string>();

  if (ctxChanged) for (const id in next.convs) candidates.add(id);
  if (convsChanged) {
    for (const id in next.convs) if (prev.convs[id] !== next.convs[id]) candidates.add(id);
    for (const id in prev.convs) {
      if (id in next.convs) continue;
      if (visible(prev.convs[id])) events.push({ type: "conv.remove", convId: id });
      mem.paths.delete(id);
      mem.details.delete(id);
    }
  }
  const runChangedFor = new Set<string>();
  if (runsChanged) {
    for (const id in next.runs) if (prev.runs[id] !== next.runs[id]) runChangedFor.add(id);
    for (const id in prev.runs) if (!(id in next.runs)) runChangedFor.add(id);
    for (const id of runChangedFor) candidates.add(id);
  }
  const added: PendingApproval[] = [];
  const removed: PendingApproval[] = [];
  const apprConvs = new Set<string>();
  if (apprChanged) {
    for (const k in next.approvals) if (!(k in prev.approvals)) added.push(next.approvals[k]);
    for (const k in prev.approvals) if (!(k in next.approvals)) removed.push(prev.approvals[k]);
    for (const a of added) apprConvs.add(a.convId);
    for (const a of removed) apprConvs.add(a.convId);
    for (const id of apprConvs) candidates.add(id);
  }
  const qAdded: PendingQuestion[] = [];
  const qRemoved: PendingQuestion[] = [];
  const qConvs = new Set<string>();
  if (questChanged) {
    for (const k in nextQ) if (!(k in prevQ)) qAdded.push(nextQ[k]);
    for (const k in prevQ) if (!(k in nextQ)) qRemoved.push(prevQ[k]);
    for (const q of qAdded) qConvs.add(q.convId);
    for (const q of qRemoved) qConvs.add(q.convId);
    for (const id of qConvs) candidates.add(id);
  }

  let pc: Map<string, number> | null = null;
  let nc: Map<string, number> | null = null;
  const countsNext = (id: string) => (nc ??= approvalCounts(next.approvals)).get(id) ?? 0;
  const countsPrev = (id: string) => (apprChanged ? (pc ??= approvalCounts(prev.approvals)) : (nc ??= approvalCounts(next.approvals))).get(id) ?? 0;
  let qpc: Map<string, number> | null = null;
  let qnc: Map<string, number> | null = null;
  const qCountsNext = (id: string) => (qnc ??= questionCounts(nextQ)).get(id) ?? 0;
  const qCountsPrev = (id: string) => (questChanged ? (qpc ??= questionCounts(prevQ)) : (qnc ??= questionCounts(nextQ))).get(id) ?? 0;

  // summaries
  const upserts: RemoteEvent[] = [];
  const runEvents: RemoteEvent[] = [];
  for (const id of candidates) {
    const c = next.convs[id];
    if (!visible(c)) continue;
    const s = summarize(c, next.ctx, next.runs[id], countsNext(id), qCountsNext(id));
    const pc = prev.convs[id];
    const ps = visible(pc) ? summarize(pc, prev.ctx, prev.runs[id], countsPrev(id), qCountsPrev(id)) : null;
    if (!ps || JSON.stringify(ps) !== JSON.stringify(s)) upserts.push({ type: "conv.upsert", conv: s });
    if (runChangedFor.has(id) && isRunning(prev.runs[id]) !== isRunning(next.runs[id])) runEvents.push({ type: "run.state", convId: id, running: isRunning(next.runs[id]) });
  }
  // a run state of a conversation that disappeared (deleted mid-run)
  for (const id of runChangedFor) {
    if (next.convs[id] || !isRunning(prev.runs[id]) || isRunning(next.runs[id])) continue;
    if (visible(prev.convs[id])) runEvents.push({ type: "run.state", convId: id, running: false });
  }
  events.push(...upserts, ...runEvents);

  // approvals
  for (const a of removed) {
    const o = mem.outcomes.get(a.callId);
    mem.outcomes.delete(a.callId);
    if (!visible(prev.convs[a.convId] ?? next.convs[a.convId])) continue;
    const ev: RemoteEvent = { type: "approval.remove", callId: a.callId, convId: a.convId, outcome: (o?.outcome ?? "cancelled") as Outcome };
    if (o?.by) ev.by = o.by;
    events.push(ev);
  }
  for (const a of added) {
    const c = next.convs[a.convId];
    if (!visible(c)) continue;
    events.push({ type: "approval.add", approval: approvalInfo(a, c.title) });
  }
  // outcomes for approvals we never saw removed are stale after one diff
  if (mem.outcomes.size > 200) mem.outcomes.clear();

  // questions
  for (const q of qRemoved) {
    const o = mem.questionOutcomes.get(q.callId);
    mem.questionOutcomes.delete(q.callId);
    if (!visible(prev.convs[q.convId] ?? next.convs[q.convId])) continue;
    const ev: RemoteEvent = { type: "question.remove", callId: q.callId, convId: q.convId };
    if (o?.cancelled) ev.cancelled = true;
    if (o?.by) ev.by = o.by;
    events.push(ev);
  }
  for (const q of qAdded) {
    const c = next.convs[q.convId];
    if (!visible(c)) continue;
    events.push({ type: "question.add", question: questionInfo(q, c.title) });
  }
  if (mem.questionOutcomes.size > 200) mem.questionOutcomes.clear();

  // subscribed conversations
  for (const id of subs) {
    const c = next.convs[id];
    if (!visible(c)) continue;
    const was = mem.subs.has(id);
    // detail / todos
    const detailDirty = !was || ctxChanged || prev.convs[id] !== c || runChangedFor.has(id) || apprConvs.has(id) || qConvs.has(id);
    if (detailDirty) {
      const d = detail(c, next.ctx, next.runs[id], countsNext(id), qCountsNext(id));
      const full = JSON.stringify(d);
      const rest = JSON.stringify({ ...d, todos: null });
      const memo = mem.details.get(id);
      if (memo && memo.full !== full) {
        if (memo.rest === rest) events.push({ type: "todos", convId: id, todos: d.todos });
        else events.push({ type: "conv.detail", convId: id, conv: d });
      }
      lruSet(mem.details, id, { full, rest }, subs);
    }
    // messages
    const entry = next.msgs[id];
    if (!entry || entry.status !== "ready") continue;
    const memo = mem.paths.get(id);
    if (memo && memo.byId === entry.byId && memo.leaf === c.currentLeafId) continue;
    const path = pathTo(entry.byId, c.currentLeafId);
    const ids = path.map((m) => m.id);
    const refs = new Map(path.map((m) => [m.id, m] as const));
    const save = () => lruSet(mem.paths, id, { byId: entry.byId, leaf: c.currentLeafId, ids, refs }, subs);
    if (!memo) {
      save();
      continue;
    }
    const appendOnly = ids.length >= memo.ids.length && memo.ids.every((x, i) => ids[i] === x);
    if (!was) {
      // re-subscribed (e.g. a phone woke up and resumed): anything missed → refetch
      const same = ids.length === memo.ids.length && appendOnly && path.every((m) => memo.refs.get(m.id) === m);
      if (!same) events.push({ type: "msg.reset", convId: id });
      save();
      continue;
    }
    if (!appendOnly) {
      events.push({ type: "msg.reset", convId: id });
      save();
      continue;
    }
    const sib = siblingLookup(entry.byId);
    for (let i = 0; i < path.length; i++) {
      const m = path[i];
      const old = memo.refs.get(m.id);
      if (old === m) continue;
      if (old && streamOnlyChange(old, m)) continue;
      const rev = bumpRev(mem, m.id);
      const live = m.pending ? next.live?.(m.id) : undefined;
      const message = sanitizeMessage(m, rev, { convId: id, siblings: sib(m), live });
      const ev: RemoteEvent = { type: "msg.upsert", convId: id, message };
      if (!old && i > 0) ev.afterId = path[i - 1].id;
      events.push(ev);
    }
    save();
  }
  mem.subs = new Set(subs);
  return events;
}

/* ───────────────────────── conv.get slice */

/** Path slice for conv.get: `limit` messages before `before` (or the newest), with revs and siblings. */
export function sliceMessages(
  convId: string,
  entry: MessagesEntry,
  leafId: string | null,
  mem: DiffMemory,
  opts: { limit: number; before?: string; live?: (msgId: string) => LiveLike | undefined },
): { messages: RMessage[]; hasMore: boolean } {
  const path = pathTo(entry.byId, leafId);
  let end = path.length;
  if (opts.before) {
    const i = path.findIndex((m) => m.id === opts.before);
    if (i >= 0) end = i;
  }
  const start = Math.max(0, end - opts.limit);
  const sib = siblingLookup(entry.byId);
  const messages = path.slice(start, end).map((m) =>
    sanitizeMessage(m, currentRev(mem, m.id), { convId, siblings: sib(m), live: m.pending ? opts.live?.(m.id) : undefined }),
  );
  return { messages, hasMore: start > 0 };
}
