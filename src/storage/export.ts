// Export / import (§3.3): v2 full backup (secrets redacted), v0.3-compatible export, per-conversation
// Markdown / JSON / HTML (HTML lazily), imports of v0.3 and v2, and the raw recovery dump.
import type { Artifact, Assistant, ChatMessage, Conversation, KnowledgeChunk, MemoryItem, Project, PromptTemplate, Settings, UsageRow } from "../core/types";
import { uid as defaultUid } from "../core/format";
import { pathTo } from "../core/tree";
import { bytesToBase64, isBlobRef, readBlobBytes, readBlobText, type BlobRecord } from "./blobs";
import { ALL_STORES, getAll, openDB, reqP } from "./db";
import { convertLegacyConversation, loadLegacyConversations, makeCollectingIngest, normalizeImportedTree, writeBatch, type ConvertCtx } from "./migrate";
import { repo } from "./repo";
import { normalizeSettings, presetsToAssistants, type LegacySettingsV1 } from "./settings";

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
export const REDACTED = "<redacted>";
const BATCH = 10;

/* ───────────────────────── redaction */

function redactMap(m: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!m) return m;
  return Object.fromEntries(Object.keys(m).map((k) => [k, REDACTED]));
}

/** Settings for a backup: MCP env/header values and provider header values redacted, remote data removed. */
export function redactSettings(s: Settings): Omit<Settings, "remote"> {
  const copy = JSON.parse(JSON.stringify(s)) as Settings & { apiKey?: unknown };
  delete copy.apiKey;
  copy.mcpServers = copy.mcpServers.map((m) => ({ ...m, env: redactMap(m.env), headers: redactMap(m.headers) }));
  copy.providers = copy.providers.map((p) => ({ ...p, headers: redactMap(p.headers) }));
  const { remote: _remote, ...rest } = copy;
  void _remote;
  return rest;
}

/* ───────────────────────── blob inlining */

async function inlineRef(ref: string): Promise<string> {
  if (!isBlobRef(ref)) return ref;
  const r = await readBlobBytes(ref).catch(() => null);
  return r ? `data:${r.mime};base64,${bytesToBase64(r.bytes)}` : ref;
}

/** Copy of a row with blobs re-inlined as data URLs and snapshots as `toolMeta.previous/after` text. */
export async function inlineMessage(m: ChatMessage): Promise<ChatMessage> {
  const out: ChatMessage = { ...m };
  delete out.hasDebug;
  if (m.attachments) {
    out.attachments = await Promise.all(
      m.attachments.map(async (a) => {
        const b = { ...a };
        delete b.thumbRef;
        if (b.dataUrl) b.dataUrl = await inlineRef(b.dataUrl);
        return b;
      }),
    );
  }
  if (m.images) out.images = await Promise.all(m.images.map(inlineRef));
  if (m.audio) {
    out.audio = await Promise.all(
      m.audio.map(async (a) => ({
        ...a,
        ref: await inlineRef(a.ref),
      })),
    );
  }
  if (m.videos) {
    out.videos = await Promise.all(
      m.videos.map(async (v) => {
        const next = { ...v, ref: await inlineRef(v.ref) };
        if (next.posterRef) next.posterRef = await inlineRef(next.posterRef);
        return next;
      }),
    );
  }
  if (m.toolImages) out.toolImages = await Promise.all(m.toolImages.map(inlineRef));
  if (m.toolMeta && (m.toolMeta.previousRef !== undefined || m.toolMeta.afterRef)) {
    const meta: Record<string, unknown> = { ...m.toolMeta };
    if (m.toolMeta.previousRef !== undefined) {
      meta.previous = m.toolMeta.previousRef ? await readBlobText(m.toolMeta.previousRef).catch(() => null) : null;
      delete meta.previousRef;
    }
    if (m.toolMeta.afterRef) {
      const t = await readBlobText(m.toolMeta.afterRef).catch(() => null);
      if (t !== null) meta.after = t;
      delete meta.afterRef;
    }
    out.toolMeta = meta;
  }
  return out;
}

/* ───────────────────────── full backup (v2) and compatible (v0.3) */

export interface ExportSources {
  settings: Settings;
  /** conversations to export (persisted, non-incognito), newest first */
  conversations: Conversation[];
}

const enc = (v: unknown) => JSON.stringify(v);

function legacyConversation(c: Conversation, rows: ChatMessage[]): Record<string, unknown> {
  const byId: Record<string, ChatMessage> = {};
  for (const r of rows) byId[r.id] = r;
  const path = pathTo(byId, c.currentLeafId).filter((m) => !m.notice);
  const params = { ...c.params, enabled: { ...c.params.enabled, "plugin.web": !!c.tools.web } };
  const model = c.model.startsWith("openrouter:") ? c.model.slice("openrouter:".length) : c.model;
  const out: Record<string, unknown> = {
    id: c.id,
    title: c.title,
    model,
    systemPrompt: c.systemPrompt,
    params,
    messages: path.map((m) => {
      const x: Record<string, unknown> = { ...m };
      delete x.convId;
      delete x.parentId;
      delete x.seq;
      delete x.turnId;
      return x;
    }),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
  if (c.pinned) out.pinned = true;
  if (c.workspace) out.workspace = c.workspace;
  if (c.agentMode && c.agentMode !== "plan") out.agentMode = c.agentMode;
  if (c.alwaysAllow?.length) out.alwaysAllow = c.alwaysAllow;
  if (c.todos?.length) out.todos = c.todos;
  if (Array.isArray(c.tools.connectors) && !c.tools.connectors.length) out.mcpOff = true;
  if (c.tools.computer) out.computerUse = true;
  return out;
}

/** Streams the backup into a Blob built from parts (one conversation at a time). */
export async function buildExportAll(src: ExportSources, opts: { compatible?: boolean } = {}): Promise<Blob> {
  const parts: string[] = [];
  const exportedAt = new Date().toISOString();
  const assistants = (await repo.loadAssistants()).filter((a) => !a.builtIn);
  if (opts.compatible) {
    parts.push(`{"app":"RouterChat","version":1,"exportedAt":${enc(exportedAt)},"conversations":[`);
    let first = true;
    for (const c of src.conversations) {
      const rows = await Promise.all((await repo.loadMessages(c.id)).map(inlineMessage));
      parts.push((first ? "" : ",") + enc(legacyConversation(c, rows)));
      first = false;
    }
    const presets = assistants.map((a) => ({ id: a.id, name: a.name, model: a.model?.startsWith("openrouter:") ? a.model.slice(11) : a.model, systemPrompt: a.instructions, params: a.params ?? { enabled: {}, values: {}, extraBody: "" } }));
    parts.push(`],"presets":${enc(presets)}}`);
    return new Blob(parts, { type: "application/json" });
  }
  parts.push(`{"format":"routerchat-backup","version":2,"exportedAt":${enc(exportedAt)},"conversations":[`);
  let first = true;
  for (const c of src.conversations) {
    const rows = await Promise.all((await repo.loadMessages(c.id)).map(inlineMessage));
    const conv: Record<string, unknown> = { ...c, messages: rows };
    delete conv.unread;
    parts.push((first ? "" : ",") + enc(conv));
    first = false;
  }
  const [projects, prompts, memory, knowledge, artifacts, usage] = await Promise.all([
    repo.loadProjects(),
    repo.loadPrompts(),
    repo.loadMemory(),
    getAll<KnowledgeChunk>("knowledge"),
    repo.loadArtifacts(),
    getAll<UsageRow>("usage"),
  ]);
  const convIds = new Set(src.conversations.map((c) => c.id));
  parts.push(`],"projects":${enc(projects)},"assistants":${enc(assistants)},"prompts":${enc(prompts)},"memory":${enc(memory)}`);
  parts.push(`,"knowledge":${enc(knowledge)},"artifacts":${enc(artifacts.filter((a) => convIds.has(a.convId)))},"usage":${enc(usage)}`);
  parts.push(`,"settings":${enc(redactSettings(src.settings))}}`);
  return new Blob(parts, { type: "application/json" });
}

/* ───────────────────────── single conversation */

function roleTitle(m: ChatMessage): string {
  const r = m.role[0].toUpperCase() + m.role.slice(1);
  return m.stats?.model ? `${r} (${m.stats.model})` : r;
}

export function conversationToMarkdown(c: Conversation, path: ChatMessage[]): string {
  const lines = [`# ${c.title}`, "", `Model: \`${c.model}\``, ""];
  if (c.systemPrompt.trim()) lines.push("## System", "", c.systemPrompt, "");
  for (const m of path) {
    if (m.notice) continue;
    if (m.role === "tool") {
      lines.push(`### Tool result${m.toolName ? ` (\`${m.toolName}\`)` : ""}`, "");
      const body = m.content.length > 4000 ? m.content.slice(0, 4000) + `\n… [${m.content.length} chars]` : m.content;
      lines.push("```", body, "```", "");
      continue;
    }
    lines.push(`## ${m.summary ? "Summary" : roleTitle(m)}`, "");
    if (m.reasoning) lines.push("<details><summary>Reasoning</summary>", "", m.reasoning, "", "</details>", "");
    if (m.content) lines.push(m.content, "");
    if (m.audio?.length) {
      for (const a of m.audio) {
        lines.push(`_Audio (${a.mime})${a.transcript ? `: ${a.transcript}` : ""}_`, "");
      }
    }
    if (m.videos?.length) {
      for (const v of m.videos) {
        const dur = v.durationSec !== undefined ? `, ${v.durationSec}s` : "";
        lines.push(`_Video (${v.mime}${dur})_`, "");
      }
    }
    if (m.decision) {
      lines.push("### Decision evaluation", "");
      for (const [k, ans] of Object.entries(m.decision.answers)) {
        const val = ans.type === "score" ? `${ans.score}` : ans.type === "noul" ? `${ans.noul}` : ans.choice;
        const conf = ans.confidence !== undefined ? ` (${Math.round(ans.confidence * 100)}%)` : "";
        lines.push(`- **${k}**: ${val}${conf}`);
      }
      lines.push("");
    }
    if (m.embedding) {
      lines.push(`_Embeddings: ${m.embedding.items.length} vector${m.embedding.items.length === 1 ? "" : "s"} (${m.embedding.dimensions}d)_`, "");
    }
    if (m.rerank) {
      lines.push(`### Reranked results (${m.rerank.results.length})`, "");
      for (const r of m.rerank.results) {
        const snippet = r.document.replace(/\s+/g, " ").trim();
        lines.push(`1. (${r.relevanceScore.toFixed(3)}) ${snippet.length > 200 ? snippet.slice(0, 199) + "…" : snippet}`);
      }
      lines.push("");
    }
    if (m.toolCalls?.length) for (const t of m.toolCalls) lines.push("```json", `// tool call: ${t.function.name}`, t.function.arguments, "```", "");
    if (m.attachments?.length) lines.push(`_Attachments: ${m.attachments.map((a) => a.name).join(", ")}_`, "");
    if (m.error) lines.push(`> Error: ${m.error}`, "");
  }
  return lines.join("\n");
}

export async function buildConversationExport(c: Conversation, rows: ChatMessage[], format: "markdown" | "json" | "html"): Promise<Blob> {
  const byId: Record<string, ChatMessage> = {};
  for (const r of rows) byId[r.id] = r;
  const path = pathTo(byId, c.currentLeafId);
  if (format === "markdown") return new Blob([conversationToMarkdown(c, path)], { type: "text/markdown" });
  if (format === "json") {
    const inlined = await Promise.all(rows.map(inlineMessage));
    const conv: Record<string, unknown> = { ...c, messages: inlined };
    delete conv.unread;
    return new Blob([enc({ format: "routerchat-conversation", version: 2, exportedAt: new Date().toISOString(), conversation: conv })], { type: "application/json" });
  }
  const inlined = await Promise.all(path.map(inlineMessage));
  const { renderConversationHtml } = await import("./exportHtml");
  return new Blob([await renderConversationHtml(c, inlined)], { type: "text/html" });
}

/* ───────────────────────── import */

export interface ImportCounts {
  conversations: number;
  assistants: number;
  prompts: number;
  projects: number;
  skipped: number;
}

export interface ImportOpts {
  replaceLibrary?: boolean;
  /** current settings shaped as v0.3 settings, for the connectors mapping of v0.3 chats */
  legacySettings?: LegacySettingsV1;
  now?: number;
  uid?: () => string;
}

function looksLikeTree(c: Record<string, unknown>): boolean {
  if ("currentLeafId" in c || "mode" in c) return true;
  const ms = Array.isArray(c.messages) ? c.messages : [];
  return ms.some((m) => isObj(m) && "parentId" in m);
}

async function existingKeys(store: "projects" | "assistants" | "prompts" | "memory" | "artifacts" | "usage"): Promise<Set<string>> {
  const db = await openDB();
  const keys = await reqP(db.transaction(store, "readonly").objectStore(store).getAllKeys());
  return new Set(keys.map(String));
}

/** Imports a JSON backup (v0.3, v1-linear, v2 full backup or v2 single conversation). Never overwrites conversations. */
export async function importBackupText(text: string, opts: ImportOpts = {}): Promise<ImportCounts> {
  let j: unknown;
  try {
    j = JSON.parse(text);
  } catch (e) {
    throw new Error(`Not a JSON file: ${(e as Error).message}`);
  }
  const now = opts.now ?? Date.now();
  const uid = opts.uid ?? defaultUid;
  const counts: ImportCounts = { conversations: 0, assistants: 0, prompts: 0, projects: 0, skipped: 0 };
  let convList: unknown[] = [];
  let isV2 = false;
  let lib: Record<string, unknown> = {};
  if (isObj(j) && j.format === "routerchat-backup") {
    if (typeof j.version === "number" && j.version > 2) throw new Error("This backup was made by a newer RouterChat version.");
    isV2 = true;
    convList = Array.isArray(j.conversations) ? j.conversations : [];
    lib = j;
  } else if (isObj(j) && j.format === "routerchat-conversation") {
    isV2 = true;
    convList = isObj(j.conversation) ? [j.conversation] : [];
  } else if (Array.isArray(j)) convList = j;
  else if (isObj(j) && Array.isArray(j.conversations)) {
    convList = j.conversations;
    lib = { presets: j.presets };
  } else if (isObj(j) && j.id && Array.isArray(j.messages)) convList = [j];
  else throw new Error("No conversations found in this file.");

  const takenMsgs = await repo.messageKeys();
  const takenConvs = await repo.convKeys();
  const replace = !!opts.replaceLibrary;
  const artifactKeys = await existingKeys("artifacts");
  const srcArtifacts = Array.isArray(lib.artifacts) ? (lib.artifacts.filter(isObj) as unknown as Artifact[]) : [];
  const artifactIdMap = new Map<string, string>();
  for (const a of srcArtifacts) artifactIdMap.set(a.id, artifactKeys.has(a.id) ? uid() : a.id);
  const convIdMap = new Map<string, string>();
  const msgIdMap = new Map<string, string>();

  for (let b = 0; b < convList.length; b += BATCH) {
    const collector = new Map<string, BlobRecord>();
    const ctx: ConvertCtx = {
      now,
      uid,
      idTaken: (id) => takenMsgs.has(id),
      markTaken: (id) => void takenMsgs.add(id),
      convIdTaken: (id) => takenConvs.has(id),
      markConvTaken: (id) => void takenConvs.add(id),
      keepFullDebug: () => false,
      legacySettings: opts.legacySettings,
      ...makeCollectingIngest(collector, now),
    };
    const convs: Conversation[] = [];
    const messages: ChatMessage[] = [];
    for (const raw of convList.slice(b, b + BATCH)) {
      if (!isObj(raw)) {
        counts.skipped++;
        continue;
      }
      try {
        if (isV2 || looksLikeTree(raw)) {
          const r = await normalizeImportedTree(raw, Array.isArray(raw.messages) ? raw.messages : [], ctx);
          for (const m of r.messages) if (m.artifactIds) m.artifactIds = m.artifactIds.map((id) => artifactIdMap.get(id) ?? id);
          for (const [o, n] of r.msgIdMap) msgIdMap.set(o, n);
          if (typeof raw.id === "string") convIdMap.set(raw.id, r.conv.id);
          convs.push(r.conv);
          messages.push(...r.messages);
        } else {
          const r = await convertLegacyConversation(raw, ctx);
          convs.push(r.conv);
          messages.push(...r.messages);
        }
        counts.conversations++;
      } catch {
        counts.skipped++;
      }
    }
    await writeBatch({ blobs: collector.values(), convs, messages });
  }

  // library (v2 backup; v0.3 presets become assistants)
  const extra: { store: "assistants" | "projects" | "prompts" | "memory" | "knowledge" | "artifacts" | "usage"; values: unknown[] }[] = [];
  const pick = async <T extends { id: string }>(store: "projects" | "assistants" | "prompts" | "memory", list: unknown, key: keyof ImportCounts | null): Promise<T[]> => {
    if (!Array.isArray(list)) return [];
    const have = await existingKeys(store);
    const out: T[] = [];
    for (const v of list) {
      if (!isObj(v) || typeof v.id !== "string") continue;
      if (store === "assistants" && v.builtIn) continue;
      if (have.has(v.id) && !replace) {
        counts.skipped++;
        continue;
      }
      out.push(v as unknown as T);
      if (key) (counts[key] as number)++;
    }
    if (out.length) extra.push({ store, values: out });
    return out;
  };
  const projects = await pick<Project>("projects", lib.projects, "projects");
  await pick<Assistant>("assistants", lib.assistants, "assistants");
  await pick<PromptTemplate>("prompts", lib.prompts, "prompts");
  await pick<MemoryItem>("memory", lib.memory, null);
  if (Array.isArray(lib.presets)) {
    const have = await existingKeys("assistants");
    const list = presetsToAssistants(lib.presets as LegacySettingsV1["presets"], now).filter((a) => {
      if (have.has(a.id) && !replace) {
        counts.skipped++;
        return false;
      }
      return true;
    });
    counts.assistants += list.length;
    if (list.length) extra.push({ store: "assistants", values: list });
  }
  if (Array.isArray(lib.knowledge) && projects.length) {
    const ok = new Set(projects.map((p) => p.id));
    const chunks = lib.knowledge.filter((k): k is Record<string, unknown> => isObj(k) && ok.has(String(k.projectId)));
    if (chunks.length) extra.push({ store: "knowledge", values: chunks });
  }
  if (srcArtifacts.length) {
    const arts: Artifact[] = [];
    for (const a of srcArtifacts) {
      const convId = convIdMap.get(a.convId);
      if (!convId) continue;
      arts.push({
        ...a,
        id: artifactIdMap.get(a.id) ?? a.id,
        convId,
        versions: (a.versions ?? []).map((v) => ({ ...v, msgId: msgIdMap.get(v.msgId) ?? v.msgId })),
      });
    }
    if (arts.length) extra.push({ store: "artifacts", values: arts });
  }
  if (Array.isArray(lib.usage)) {
    const have = await existingKeys("usage");
    const rows = lib.usage.filter((u): u is Record<string, unknown> => isObj(u) && typeof u.key === "string" && !have.has(u.key));
    if (rows.length) extra.push({ store: "usage", values: rows });
  }
  if (extra.length) await writeBatch({ blobs: [], convs: [], messages: [], extra });
  return counts;
}

/* ───────────────────────── raw recovery dump */

/** Dump of every object store plus the legacy key; works even when the migration failed. */
export async function buildRawBackup(): Promise<Blob> {
  const parts: string[] = [`{"format":"routerchat-raw","exportedAt":${enc(new Date().toISOString())}`];
  try {
    const db = await openDB();
    for (const store of ALL_STORES) {
      try {
        const rows = await reqP(db.transaction(store, "readonly").objectStore(store).getAll());
        if (store === "blobs") {
          parts.push(`,"blobs":[`);
          let first = true;
          for (const r of rows as BlobRecord[]) {
            const bytes = new Uint8Array(await r.data.arrayBuffer());
            const { data: _d, ...rest } = r;
            void _d;
            parts.push((first ? "" : ",") + enc({ ...rest, dataBase64: bytesToBase64(bytes) }));
            first = false;
          }
          parts.push("]");
        } else parts.push(`,${enc(store)}:${enc(rows)}`);
      } catch (e) {
        parts.push(`,${enc(store + "Error")}:${enc(String((e as Error)?.message ?? e))}`);
      }
    }
  } catch (e) {
    parts.push(`,"dbError":${enc(String((e as Error)?.message ?? e))}`);
  }
  try {
    const legacy = await loadLegacyConversations();
    parts.push(`,"legacyConversations":${enc(legacy ?? null)}`);
  } catch (e) {
    parts.push(`,"legacyError":${enc(String((e as Error)?.message ?? e))}`);
  }
  try {
    const ls = (globalThis as { localStorage?: Storage }).localStorage;
    if (ls) {
      const v1 = ls.getItem("routerchat.settings.v1");
      const v2 = ls.getItem("routerchat.settings.v2");
      // the v1 object may still hold the legacy API key: never include it
      const v1o = v1 ? (JSON.parse(v1) as Record<string, unknown>) : null;
      if (v1o) delete v1o.apiKey;
      let v2o: unknown = null;
      try {
        v2o = v2 ? redactSettings(normalizeSettings(JSON.parse(v2))) : null;
      } catch {
        v2o = null;
      }
      parts.push(`,"settingsV1":${enc(v1o)},"settingsV2":${enc(v2o)}`);
    }
  } catch {
    /* ignore */
  }
  parts.push("}");
  return new Blob(parts, { type: "application/json" });
}
