// v0.3 → v1 migration (§3.3 items 0–10, performance.md §2.7) and the shared row normalisation used by imports.
import { createStore as kvCreateStore, del as kvDel, get as kvGet } from "idb-keyval";
import type { AgentMode, Assistant, Attachment, BlobRef, ChatMessage, Conversation, GeneratedAudio, GeneratedVideo, ToolMeta } from "../core/types";
import { uid as defaultUid } from "../core/format";
import { decodeDataUrl, prepareBlob, snapshotToolMeta, type BlobRecord } from "./blobs";
import { openDB, txDone } from "./db";
import { summaryRecord, type DebugRecord } from "./debug";
import { repo, type LegacyBackupMeta, type MigratedMeta, type SchemaMeta } from "./repo";
import { DEFAULT_SETTINGS, normalizeParamShape, presetsToAssistants, toModelRef, type LegacySettingsV1 } from "./settings";
import { INTERRUPTED_TEXT, MigrationError, UPGRADE_NOTICE, deriveStats, previewOf } from "./rows";

export { INTERRUPTED_TEXT, MigrationError, UPGRADE_NOTICE, deriveStats, previewOf };

export const LEGACY_DB = "keyval-store";
export const LEGACY_STORE = "keyval";
export const LEGACY_KEY = "routerchat.conversations.v1";
const DAY = 86_400_000;
const BATCH = 10;
const AGENT_MODES = new Set<AgentMode>(["plan", "read-only", "ask", "auto-edit", "full"]);
const ROLES = new Set(["system", "user", "assistant", "tool"]);
const TOOL_STATUSES = new Set(["running", "ok", "error", "denied", "cancelled"]);


const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown, d = "") => (typeof v === "string" ? v : d);
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/* ───────────────────────── legacy access (idb-keyval's default DB) */

export async function loadLegacyConversations(): Promise<unknown> {
  return kvGet(LEGACY_KEY, kvCreateStore(LEGACY_DB, LEGACY_STORE));
}

export async function deleteLegacyConversations(): Promise<void> {
  await kvDel(LEGACY_KEY, kvCreateStore(LEGACY_DB, LEGACY_STORE));
}



/* ───────────────────────── conversion context */

export interface IngestResult {
  ref: BlobRef;
  thumbRef?: BlobRef;
}

export interface ConvertCtx {
  now: number;
  uid: () => string;
  /** message id already used (store or earlier in this run) */
  idTaken: (id: string) => boolean;
  markTaken: (id: string) => void;
  convIdTaken: (id: string) => boolean;
  markConvTaken: (id: string) => void;
  ingest: (dataUrl: string, opts: { thumb?: boolean }) => Promise<IngestResult>;
  ingestText: (text: string) => Promise<BlobRef>;
  /** keep the full debug record for this legacy message (the newest 20 assistant messages overall) */
  keepFullDebug: (raw: unknown) => boolean;
  /** v0.3 settings, for the connectors mapping */
  legacySettings?: LegacySettingsV1;
}

export interface Converted {
  conv: Conversation;
  messages: ChatMessage[];
  debug: DebugRecord[];
  /** at least one attachment stayed inline */
  partial: boolean;
}

/** Ingest every data: URL in a message's binary fields. Failures keep the raw value and set `partial`. */
async function ingestMessageBinaries(m: ChatMessage, ctx: Pick<ConvertCtx, "ingest" | "ingestText">): Promise<boolean> {
  let partial = false;
  if (Array.isArray(m.attachments)) {
    const atts: Attachment[] = [];
    for (const a of m.attachments) {
      if (!isObj(a)) continue;
      const att = { ...a } as Attachment;
      if (typeof att.dataUrl === "string" && att.dataUrl.startsWith("data:")) {
        try {
          const r = await ctx.ingest(att.dataUrl, { thumb: att.kind === "image" ? undefined : false });
          att.dataUrl = r.ref;
          if (r.thumbRef) att.thumbRef = r.thumbRef;
        } catch {
          partial = true;
        }
      }
      atts.push(att);
    }
    m.attachments = atts;
  }
  for (const field of ["images", "toolImages"] as const) {
    const list = m[field];
    if (!Array.isArray(list)) continue;
    const out: string[] = [];
    for (const v of list) {
      if (typeof v === "string" && v.startsWith("data:")) {
        try {
          out.push((await ctx.ingest(v, {})).ref);
        } catch {
          partial = true;
          out.push(v);
        }
      } else if (typeof v === "string") out.push(v);
    }
    m[field] = out;
  }
  if (Array.isArray(m.audio)) {
    const out: GeneratedAudio[] = [];
    for (const item of m.audio) {
      if (!isObj(item)) continue;
      const a = { ...item } as unknown as GeneratedAudio;
      if (typeof a.ref === "string" && a.ref.startsWith("data:")) {
        try {
          a.ref = (await ctx.ingest(a.ref, { thumb: false })).ref;
        } catch {
          partial = true;
        }
      }
      out.push(a);
    }
    m.audio = out;
  }
  if (Array.isArray(m.videos)) {
    const out: GeneratedVideo[] = [];
    for (const item of m.videos) {
      if (!isObj(item)) continue;
      const v = { ...item } as unknown as GeneratedVideo;
      if (typeof v.ref === "string" && v.ref.startsWith("data:")) {
        try {
          v.ref = (await ctx.ingest(v.ref, { thumb: false })).ref;
        } catch {
          partial = true;
        }
      }
      if (typeof v.posterRef === "string" && v.posterRef.startsWith("data:")) {
        try {
          v.posterRef = (await ctx.ingest(v.posterRef, {})).ref;
        } catch {
          partial = true;
        }
      }
      out.push(v);
    }
    m.videos = out;
  }
  if (m.toolMeta && isObj(m.toolMeta) && ("previous" in m.toolMeta || "after" in m.toolMeta)) {
    try {
      m.toolMeta = await snapshotToolMeta(m.toolMeta as ToolMeta, ctx.ingestText);
    } catch {
      partial = true;
    }
  }
  return partial;
}

const COPY_FIELDS = [
  "reasoning",
  "reasoningDetails",
  "attachments",
  "images",
  "audio",
  "videos",
  "decision",
  "embedding",
  "rerank",
  "toolCalls",
  "toolCallId",
  "annotations",
  "logprobs",
  "stats",
  "error",
  "errorCode",
  "toolName",
  "toolStatus",
  "toolMeta",
  "toolImages",
  "toolDurationMs",
  "undone",
  "summary",
  "notice",
  "via",
  "artifactIds",
  "hasDebug",
  "turnId",
] as const;

/** Copies known optional fields from a loose legacy/import row. */
function copyFields(src: Record<string, unknown>, dst: ChatMessage): void {
  const d = dst as unknown as Record<string, unknown>;
  for (const k of COPY_FIELDS) if (src[k] !== undefined && src[k] !== null) d[k] = src[k];
  if (dst.toolStatus && !TOOL_STATUSES.has(dst.toolStatus)) delete dst.toolStatus;
  if (dst.attachments && !Array.isArray(dst.attachments)) delete dst.attachments;
  if (dst.audio && !Array.isArray(dst.audio)) delete dst.audio;
  if (dst.videos && !Array.isArray(dst.videos)) delete dst.videos;
  if (dst.decision && !isObj(dst.decision)) delete dst.decision;
  if (dst.embedding && !isObj(dst.embedding)) delete dst.embedding;
  if (dst.rerank && !isObj(dst.rerank)) delete dst.rerank;
  if (dst.toolCalls && !Array.isArray(dst.toolCalls)) delete dst.toolCalls;
}

/** Pending/running rows from a crash or an export become "interrupted". */
function normalizeInterrupted(m: ChatMessage): void {
  if (m.pending) {
    delete m.pending;
    m.error = m.error ?? INTERRUPTED_TEXT;
    m.errorCode = m.errorCode ?? "interrupted";
  }
  if (m.toolStatus === "running") {
    m.toolStatus = "cancelled";
    if (!m.content) m.content = "Interrupted: the app was closed.";
  }
}

function hasDebugData(raw: Record<string, unknown>): boolean {
  const d = raw.debug;
  return isObj(d) && (d.request !== undefined || d.response !== undefined);
}

/** Pure conversion of one v0.3 conversation (no DB access; binaries go through ctx.ingest). */
export async function convertLegacyConversation(raw: unknown, ctx: ConvertCtx): Promise<Converted> {
  if (!isObj(raw)) throw new Error("Not a conversation object");
  let convId = str(raw.id) || ctx.uid();
  if (ctx.convIdTaken(convId)) convId = ctx.uid();
  ctx.markConvTaken(convId);
  const rawMsgs = Array.isArray(raw.messages) ? raw.messages : [];
  const createdAt = num(raw.createdAt) ?? ctx.now;
  const messages: ChatMessage[] = [];
  const debug: DebugRecord[] = [];
  const idMap = new Map<string, string>();
  let partial = false;
  let prev: string | null = null;
  let turn: string | undefined;
  for (const rm of rawMsgs) {
    if (!isObj(rm)) continue;
    try {
      const oldId = str(rm.id);
      let id = oldId || ctx.uid();
      if (ctx.idTaken(id)) id = ctx.uid();
      ctx.markTaken(id);
      if (oldId) idMap.set(oldId, id);
      const role = (ROLES.has(str(rm.role)) ? rm.role : "user") as ChatMessage["role"];
      const m: ChatMessage = {
        id,
        convId,
        parentId: prev,
        seq: messages.length,
        role,
        content: typeof rm.content === "string" ? rm.content : rm.content == null ? "" : JSON.stringify(rm.content),
        createdAt: num(rm.createdAt) ?? createdAt,
      };
      copyFields(rm, m);
      delete m.turnId;
      if (rm.pending) m.pending = true;
      normalizeInterrupted(m);
      if (m.stats && isObj(m.stats) && !m.stats.providerId) m.stats = { ...m.stats, providerId: "openrouter" };
      if (role === "user") turn = id;
      if ((role === "user" || role === "assistant" || role === "tool") && turn) m.turnId = turn;
      if (await ingestMessageBinaries(m, ctx)) partial = true;
      if (hasDebugData(rm)) {
        const d = rm.debug as { request?: unknown; response?: unknown };
        m.hasDebug = true;
        const base = { msgId: id, convId, createdAt: m.createdAt, request: d.request, response: d.response };
        debug.push(ctx.keepFullDebug(rm) ? { ...base, full: true } : summaryRecord(base));
      }
      messages.push(m);
      prev = id;
    } catch {
      partial = true;
    }
  }
  // rewrite references to re-id'd messages (toolCallId only matters when it pointed at a message id)
  for (const m of messages) if (m.toolCallId && idMap.has(m.toolCallId) && idMap.get(m.toolCallId) !== m.toolCallId) m.toolCallId = idMap.get(m.toolCallId);
  if (partial) {
    const nid = ctx.uid();
    ctx.markTaken(nid);
    messages.push({ id: nid, convId, parentId: prev, seq: messages.length, role: "system", notice: true, content: UPGRADE_NOTICE, createdAt: messages[messages.length - 1]?.createdAt ?? createdAt });
    prev = nid;
  }
  const params = normalizeParamShape(raw.params);
  const web = params.enabled["plugin.web"] === true;
  if ("plugin.web" in params.enabled) params.enabled = { ...params.enabled, "plugin.web": false };
  const servers = ctx.legacySettings?.mcpServers ?? [];
  const connectorsOn = !raw.mcpOff && servers.some((s) => s && s.enabled === true);
  const title = str(raw.title) || "New chat";
  const workspace = str(raw.workspace);
  const conv: Conversation = {
    id: convId,
    title,
    titleSource: title === "New chat" ? "default" : "auto",
    mode: workspace ? "workspace" : "chat",
    model: toModelRef(str(raw.model) || DEFAULT_SETTINGS.defaultModels.chat),
    systemPrompt: str(raw.systemPrompt),
    params,
    tools: { web, connectors: connectorsOn ? "all" : [], computer: !!raw.computerUse },
    createdAt,
    updatedAt: num(raw.updatedAt) ?? createdAt,
    currentLeafId: prev,
    ...deriveStats(messages, messages),
  };
  if (raw.pinned) conv.pinned = true;
  if (workspace) conv.workspace = workspace;
  if (typeof raw.agentMode === "string" && AGENT_MODES.has(raw.agentMode as AgentMode)) conv.agentMode = raw.agentMode as AgentMode;
  if (Array.isArray(raw.alwaysAllow)) conv.alwaysAllow = raw.alwaysAllow.filter((x): x is string => typeof x === "string");
  if (Array.isArray(raw.todos)) conv.todos = raw.todos.filter(isObj).map((t) => ({ content: str(t.content), status: t.status === "completed" || t.status === "in_progress" ? t.status : "pending" }));
  if (Array.isArray(raw.tags)) conv.tags = raw.tags.filter((x): x is string => typeof x === "string");
  return { conv, messages, debug, partial };
}

/**
 * Normalisation for imported v2 trees (and anything else that arrives with tree rows): ids (re-id + parent/leaf/turn
 * remap), blobs, snapshots, interrupted rows, seq order and denormalised fields.
 */
export async function normalizeImportedTree(rawConv: Record<string, unknown>, rawRows: unknown[], ctx: ConvertCtx): Promise<Converted & { msgIdMap: Map<string, string> }> {
  let convId = str(rawConv.id) || ctx.uid();
  if (ctx.convIdTaken(convId)) convId = ctx.uid();
  ctx.markConvTaken(convId);
  const idMap = new Map<string, string>();
  const rows = rawRows.filter(isObj).sort((a, b) => (num(a.seq) ?? 0) - (num(b.seq) ?? 0));
  for (const r of rows) {
    const old = str(r.id);
    let id = old || ctx.uid();
    if (ctx.idTaken(id) || (old && idMap.has(old))) id = ctx.uid();
    ctx.markTaken(id);
    if (old && !idMap.has(old)) idMap.set(old, id);
    (r as { __newId?: string }).__newId = id;
  }
  const messages: ChatMessage[] = [];
  const debug: DebugRecord[] = [];
  let partial = false;
  const now = ctx.now;
  for (const r of rows) {
    try {
      const id = (r as { __newId: string }).__newId;
      const parentOld = r.parentId;
      const parentId = typeof parentOld === "string" ? idMap.get(parentOld) ?? null : null;
      const m: ChatMessage = {
        id,
        convId,
        parentId,
        seq: messages.length,
        role: (ROLES.has(str(r.role)) ? r.role : "user") as ChatMessage["role"],
        content: typeof r.content === "string" ? r.content : "",
        createdAt: num(r.createdAt) ?? now,
      };
      copyFields(r, m);
      if (m.turnId) m.turnId = idMap.get(m.turnId) ?? m.turnId;
      if (r.pending) m.pending = true;
      normalizeInterrupted(m);
      delete m.hasDebug;
      if (await ingestMessageBinaries(m, ctx)) partial = true;
      messages.push(m);
    } catch {
      partial = true;
    }
  }
  const byId: Record<string, ChatMessage> = {};
  for (const m of messages) byId[m.id] = m;
  // parents that failed to import: attach to null so the tree stays valid
  for (const m of messages) if (m.parentId && !byId[m.parentId]) m.parentId = null;
  const oldLeaf = str(rawConv.currentLeafId);
  let leaf: string | null = oldLeaf ? idMap.get(oldLeaf) ?? null : null;
  if (leaf && !byId[leaf]) leaf = null;
  if (!leaf && messages.length) leaf = messages[messages.length - 1].id;
  if (partial) {
    const nid = ctx.uid();
    ctx.markTaken(nid);
    const n: ChatMessage = { id: nid, convId, parentId: leaf, seq: messages.length, role: "system", notice: true, content: UPGRADE_NOTICE, createdAt: now };
    messages.push(n);
    byId[nid] = n;
    leaf = nid;
  }
  const path: ChatMessage[] = [];
  {
    const seen = new Set<string>();
    let cur = leaf;
    while (cur && byId[cur] && !seen.has(cur)) {
      seen.add(cur);
      path.push(byId[cur]);
      cur = byId[cur].parentId;
    }
    path.reverse();
  }
  const base = rawConv as Partial<Conversation>;
  const params = normalizeParamShape(base.params);
  const tools = isObj(base.tools)
    ? { web: !!base.tools.web, connectors: Array.isArray(base.tools.connectors) || base.tools.connectors === "all" ? base.tools.connectors : [], computer: !!base.tools.computer }
    : { web: false, connectors: [] as string[], computer: false };
  const title = str(base.title) || "New chat";
  const conv: Conversation = {
    ...(base as Conversation),
    id: convId,
    title,
    titleSource: base.titleSource === "user" || base.titleSource === "auto" || base.titleSource === "default" ? base.titleSource : title === "New chat" ? "default" : "auto",
    mode: base.mode === "workspace" || (!base.mode && base.workspace) ? "workspace" : "chat",
    model: toModelRef(str(base.model) || DEFAULT_SETTINGS.defaultModels.chat),
    systemPrompt: str(base.systemPrompt),
    params,
    tools,
    createdAt: num(base.createdAt) ?? now,
    updatedAt: num(base.updatedAt) ?? now,
    currentLeafId: leaf,
    ...deriveStats(messages, path),
  };
  delete (conv as Partial<Conversation>).incognito;
  delete (conv as Partial<Conversation>).unread;
  delete (conv as { messages?: unknown }).messages;
  if (conv.plan) conv.plan = { ...conv.plan, msgId: idMap.get(conv.plan.msgId) ?? conv.plan.msgId };
  for (const r of rows) delete (r as { __newId?: string }).__newId;
  return { conv, messages, debug, partial, msgIdMap: idMap };
}

/* ───────────────────────── batch writer */

/** Collects blob records produced while converting a batch (written in the batch transaction). */
export function makeCollectingIngest(collector: Map<string, BlobRecord>, now: number): Pick<ConvertCtx, "ingest" | "ingestText"> {
  return {
    async ingest(dataUrl, opts) {
      const { mime, bytes } = decodeDataUrl(dataUrl);
      const p = await prepareBlob(bytes, mime, { thumb: opts.thumb }, now);
      for (const r of p.records) collector.set(r.hash, r);
      return { ref: p.ref, thumbRef: p.thumbRef };
    },
    async ingestText(text) {
      const p = await prepareBlob(new TextEncoder().encode(text), "text/plain;charset=utf-8", { gzip: true, thumb: false }, now);
      for (const r of p.records) collector.set(r.hash, r);
      return p.ref;
    },
  };
}

export interface BatchWrite {
  blobs: Iterable<BlobRecord>;
  convs: Conversation[];
  messages: ChatMessage[];
  debug?: DebugRecord[];
  meta?: { key: string }[];
  extra?: { store: "assistants" | "projects" | "prompts" | "memory" | "knowledge" | "artifacts" | "usage"; values: unknown[] }[];
}

/** One readwrite transaction for a converted batch (blobs are put only when absent). */
export async function writeBatch(b: BatchWrite): Promise<void> {
  const stores = new Set<string>(["blobs", "convs", "messages"]);
  if (b.debug?.length) stores.add("debug");
  if (b.meta?.length) stores.add("meta");
  for (const e of b.extra ?? []) if (e.values.length) stores.add(e.store);
  const db = await openDB();
  const tx = db.transaction([...stores], "readwrite");
  const done = txDone(tx);
  const blobs = tx.objectStore("blobs");
  for (const r of b.blobs) {
    const g = blobs.getKey(r.hash);
    g.onsuccess = () => {
      if (g.result === undefined) blobs.put(r);
    };
  }
  const convs = tx.objectStore("convs");
  for (const c of b.convs) convs.put(c);
  const msgs = tx.objectStore("messages");
  for (const m of b.messages) msgs.put(m);
  if (b.debug?.length) {
    const os = tx.objectStore("debug");
    for (const d of b.debug) os.put(d);
  }
  if (b.meta?.length) {
    const os = tx.objectStore("meta");
    for (const m of b.meta) os.put(m);
  }
  for (const e of b.extra ?? []) {
    if (!e.values.length) continue;
    const os = tx.objectStore(e.store);
    for (const v of e.values) os.put(v);
  }
  await done;
}

/* ───────────────────────── runner */

export interface MigrationResult {
  /** a v0.3 profile was found and migrated during this call */
  migrated: boolean;
  conversations: number;
  failed: { id: string; title: string }[];
}

export interface MigrationOpts {
  onProgress?: (p: { done: number; total: number }) => void;
  loadLegacy?: () => Promise<unknown>;
  legacySettings?: LegacySettingsV1;
  /** retry even after 2 failed attempts (the "Retry" button) */
  force?: boolean;
  now?: number;
  uid?: () => string;
  /** called between batches (default: a macrotask yield) */
  yieldFn?: () => Promise<void>;
}

const legacyKeyOf = (c: unknown, i: number) => (isObj(c) && typeof c.id === "string" && c.id ? c.id : `@${i}`);

const defaultYield = () =>
  new Promise<void>((r) => {
    const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
    if (s?.yield) void s.yield().then(r);
    else setTimeout(r, 0);
  });

/** Idempotent v0.3 migration. Throws MigrationError (paused = attempts exhausted). */
export async function runMigration(opts: MigrationOpts = {}): Promise<MigrationResult> {
  const now = opts.now ?? Date.now();
  const uid = opts.uid ?? defaultUid;
  const none: MigrationResult = { migrated: false, conversations: 0, failed: [] };
  const schema = await repo.meta<SchemaMeta>("schema");
  if (schema && schema.version >= 2 && !schema.migrating) return none;
  const attempts = schema?.migrationAttempts ?? 0;
  if (schema?.migrating && attempts >= 2 && !opts.force) throw new MigrationError("The upgrade failed twice.", true);

  // counted before anything can fail (reading the legacy value included)
  await repo.putMeta({ ...(schema ?? {}), key: "schema", version: 1, migrating: true, migrationAttempts: attempts + 1 } satisfies SchemaMeta);

  let legacy: unknown;
  try {
    legacy = await (opts.loadLegacy ?? loadLegacyConversations)();
  } catch (e) {
    throw new MigrationError(`Couldn't read the v0.3 data: ${(e as Error)?.message ?? e}`, false, e);
  }
  const legacySettings = opts.legacySettings;
  const list: unknown[] = Array.isArray(legacy) ? legacy : [];
  const assistants: Assistant[] = presetsToAssistants(legacySettings?.presets, now);

  if (!list.length) {
    // fresh install (or a v0.3 profile without chats)
    if (assistants.length) await writeBatch({ blobs: [], convs: [], messages: [], extra: [{ store: "assistants", values: assistants }] });
    const next: SchemaMeta = { key: "schema", version: 2 };
    if (legacySettings) next.migratedFromV1At = now;
    await repo.putMeta(next);
    return { migrated: !!legacySettings, conversations: 0, failed: [] };
  }

  try {
    const migrated: MigratedMeta = (await repo.meta<MigratedMeta>("migrated")) ?? { key: "migrated", ids: {}, failed: [] };
    migrated.failed = [];
    const takenMsgs = await repo.messageKeys();
    const takenConvs = await repo.convKeys();

    // full debug only for the newest 20 assistant messages overall
    const withDebug: { m: Record<string, unknown>; t: number }[] = [];
    for (const c of list) {
      if (!isObj(c) || !Array.isArray(c.messages)) continue;
      for (const m of c.messages) if (isObj(m) && m.role === "assistant" && hasDebugData(m)) withDebug.push({ m, t: num(m.createdAt) ?? 0 });
    }
    withDebug.sort((a, b) => b.t - a.t);
    const keepFull = new Set<unknown>(withDebug.slice(0, 20).map((x) => x.m));
    withDebug.length = 0;

    const order = list
      .map((c, i) => ({ i, t: isObj(c) ? num(c.updatedAt) ?? num(c.createdAt) ?? 0 : 0 }))
      .sort((a, b) => b.t - a.t)
      .map((x) => x.i);
    const total = list.length;
    const pending = order.filter((i) => !migrated.ids[legacyKeyOf(list[i], i)]);
    let done = total - pending.length;
    opts.onProgress?.({ done, total });
    let converted = 0;

    for (let b = 0; b < pending.length; b += BATCH) {
      const batch = pending.slice(b, b + BATCH);
      const collector = new Map<string, BlobRecord>();
      const ctx: ConvertCtx = {
        now,
        uid,
        idTaken: (id) => takenMsgs.has(id),
        markTaken: (id) => void takenMsgs.add(id),
        convIdTaken: (id) => takenConvs.has(id),
        markConvTaken: (id) => void takenConvs.add(id),
        keepFullDebug: (raw) => keepFull.has(raw),
        legacySettings,
        ...makeCollectingIngest(collector, now),
      };
      const convs: Conversation[] = [];
      const messages: ChatMessage[] = [];
      const debug: DebugRecord[] = [];
      for (const i of batch) {
        const raw = list[i];
        const key = legacyKeyOf(raw, i);
        try {
          const r = await convertLegacyConversation(raw, ctx);
          convs.push(r.conv);
          messages.push(...r.messages);
          debug.push(...r.debug);
          const legacyCount = isObj(raw) && Array.isArray(raw.messages) ? raw.messages.length : 0;
          migrated.ids[key] = { newId: r.conv.id, messages: legacyCount };
        } catch {
          migrated.failed.push({ id: key, title: isObj(raw) ? str(raw.title, "Untitled") : "Untitled" });
        }
      }
      try {
        await writeBatch({ blobs: collector.values(), convs, messages, debug, meta: [migrated] });
      } catch (e) {
        throw new MigrationError(`Saving upgraded chats failed: ${(e as Error)?.message ?? e}`, false, e);
      }
      converted += convs.length;
      // release references so the GC can reclaim the legacy copy batch by batch
      for (const i of batch) list[i] = null;
      done += batch.length;
      opts.onProgress?.({ done, total });
      await (opts.yieldFn ?? defaultYield)();
    }

    if (assistants.length) await writeBatch({ blobs: [], convs: [], messages: [], extra: [{ store: "assistants", values: assistants }] });
    const finalSchema: SchemaMeta = {
      key: "schema",
      version: 2,
      migrationAttempts: attempts + 1,
      migratedFromV1At: now,
      legacyDeleteAfter: now + 14 * DAY,
    };
    if (schema?.migrationSkipped) finalSchema.migrationSkipped = true;
    await repo.putMeta(finalSchema);
    return { migrated: true, conversations: converted, failed: migrated.failed };
  } catch (e) {
    throw e instanceof MigrationError ? e : new MigrationError(`The upgrade failed: ${(e as Error)?.message ?? e}`, false, e);
  }
}

/** "Skip for now": start with the chats migrated so far; the legacy key is never deleted while skipped. */
export async function skipMigration(): Promise<void> {
  const schema = (await repo.meta<SchemaMeta>("schema")) ?? { key: "schema", version: 1 };
  await repo.putMeta({ ...schema, key: "schema", version: 2, migrating: false, migrationSkipped: true });
}

/** "Retry": reset the attempts counter so the next bootstrap migrates again. */
export async function resetMigrationAttempts(): Promise<void> {
  const schema = await repo.meta<SchemaMeta>("schema");
  if (schema) await repo.putMeta({ ...schema, migrationAttempts: 0 });
}

/* ───────────────────────── legacy key deletion (§3.3 item 9) */

export interface HousekeepingDeps {
  now?: number;
  loadLegacy?: () => Promise<unknown>;
  deleteLegacy?: () => Promise<void>;
  /** P07's backup_write; rejects when unavailable → deletion postponed */
  backupWrite?: (name: string, content: string) => Promise<string>;
}

/**
 * Writes the one-time legacy backup and deletes the legacy key once: (a) every legacy conversation is in the
 * id map with a matching message count and its conversation exists, (b) the backup was written, (c) 14 days passed
 * and the migration was not skipped. Returns what happened.
 */
export async function legacyHousekeeping(deps: HousekeepingDeps = {}): Promise<"not-migrated" | "done" | "postponed" | "kept" | "deleted"> {
  const now = deps.now ?? Date.now();
  const schema = await repo.meta<SchemaMeta>("schema");
  if (!schema || schema.version < 2 || !schema.migratedFromV1At || schema.migrating) return "not-migrated";
  if (schema.legacyDeleted) return "done";
  if (schema.legacyCheckFailedAt && now - schema.legacyCheckFailedAt < 7 * DAY) return "kept";
  const load = deps.loadLegacy ?? loadLegacyConversations;
  let legacy: unknown;
  const backup = (await repo.meta<LegacyBackupMeta>("legacyBackup")) ?? { key: "legacyBackup" };
  if (!backup.path) {
    if (!deps.backupWrite) return "postponed";
    legacy = await load();
    if (legacy === undefined) {
      await repo.putMeta({ ...schema, legacyDeleted: true });
      return "done";
    }
    try {
      const d = new Date(now);
      const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const path = await deps.backupWrite(`v0.3-conversations-${date}.json`, JSON.stringify(legacy));
      await repo.putMeta({ key: "legacyBackup", path } satisfies LegacyBackupMeta);
      backup.path = path;
    } catch {
      return "postponed";
    }
  }
  if (schema.migrationSkipped) return "kept";
  if (!schema.legacyDeleteAfter || now < schema.legacyDeleteAfter) return "postponed";
  if (legacy === undefined) legacy = await load();
  if (legacy === undefined) {
    await repo.putMeta({ ...schema, legacyDeleted: true });
    return "done";
  }
  const list = Array.isArray(legacy) ? legacy : [];
  const map = (await repo.meta<MigratedMeta>("migrated"))?.ids ?? {};
  const convKeys = await repo.convKeys();
  const complete = list.every((c, i) => {
    const e = map[legacyKeyOf(c, i)];
    const count = isObj(c) && Array.isArray(c.messages) ? c.messages.length : 0;
    return !!e && e.messages === count && convKeys.has(e.newId);
  });
  if (!complete) {
    await repo.putMeta({ ...schema, legacyCheckFailedAt: now });
    return "kept";
  }
  await (deps.deleteLegacy ?? deleteLegacyConversations)();
  await repo.putMeta({ ...schema, legacyDeleted: true });
  return "deleted";
}
