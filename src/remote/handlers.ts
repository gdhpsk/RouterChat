// Request handlers of the remote bridge (remote-control.md §5.4 + SPEC §4.9). Every handler works on the stores and
// engine() through injected deps (testable without Tauri, IndexedDB or React). Payloads are validated first.
import type {
  AgentMode,
  Assistant,
  Attachment,
  Conversation,
  ModelInfo,
  PendingApproval,
  PendingQuestion,
  RunState,
  Settings,
} from "../core/types";
import { EngineError, type EngineApi } from "../core/engine";
import { pathTo } from "../core/tree";
import { clampForDevice, modeAllowed, needsClamp, planApprovalMode } from "./clamp";
import {
  approvalInfo,
  currentRev,
  detail,
  isRunning,
  publicSettings,
  questionInfo,
  sanitizeMessage,
  siblingLookup,
  sliceMessages,
  summarize,
  type DiffMemory,
  type LiveLike,
  type MessagesEntry,
  type SummaryContext,
} from "./diff";
import {
  LIMITS,
  RemoteFault,
  STOP_KINDS,
  WRITE_KINDS,
  type DeviceRef,
  type DirEntry,
  type ModelLite,
  type RemoteCaps,
  type RemoteError,
  type RemoteEvent,
  type RequestKind,
  type RequestMap,
  type ResponseMap,
  type UploadAttachment,
} from "./protocol";
import { safeRelPath, validateRequest } from "./validate";

/** What the handlers need from the app. `runtime.ts` builds the live version; tests pass fakes. */
export interface BridgeDeps {
  engine(): EngineApi;
  convs(): Record<string, Conversation>;
  messages(convId: string): MessagesEntry | undefined;
  ensureMessages(convId: string): Promise<void>;
  runs(): Record<string, RunState>;
  approvals(): Record<string, PendingApproval>;
  questions?(): Record<string, PendingQuestion>;
  settings(): Settings;
  summaryContext(): SummaryContext;
  /** merged built-in + library assistants */
  assistants(): Assistant[];
  projectExists(id: string): boolean;
  live(msgId: string): LiveLike | undefined;
  resolveNewConversation(init: Partial<Conversation>): Conversation;
  newConversation(init: Partial<Conversation>): Conversation;
  updateConversation(id: string, fn: (c: Conversation) => Conversation, opts?: { touch?: boolean }): void;
  setArchived(ids: string[], archived: boolean): void;
  selectSibling(convId: string, msgId: string, dir: "prev" | "next"): void;
  resolveBlob(ref: string): Promise<string>;
  call<T>(cmd: string, args: Record<string, unknown>): Promise<T>;
  models(): { list: ModelInfo[]; byRef: Record<string, ModelInfo> };
  /** slash lookup: undefined = not a slash command; remoteSafe tells whether a phone may run it */
  slash(text: string): { name: string; remoteSafe: boolean } | undefined;
  /** desktop toast for audit-worthy remote actions (one action max) */
  notifyDesktop(text: string, open?: { convId: string }): void;
  /** fire-and-forget events to remote clients (toasts) */
  emit(events: RemoteEvent[]): void;
  mem: DiffMemory;
  darkTheme(): boolean;
  uid(): string;
  now(): number;
}

export type Handler<K extends RequestKind> = (p: RequestMap[K], device: DeviceRef) => Promise<ResponseMap[K]> | ResponseMap[K];

export function capsOf(s: Settings): RemoteCaps {
  const r = s.remote;
  return { allowAlways: !!r?.allowAlways, allowEscalation: !!r?.allowEscalation, readOnlyCanStop: r?.readOnlyCanStop !== false };
}

/** EngineError / RemoteFault / anything → wire error. */
export function toRemoteError(e: unknown): RemoteError {
  if (e instanceof RemoteFault) return { code: e.code, message: e.message };
  if (e instanceof EngineError) {
    const code = e.code === "busy" ? "busy" : e.code === "not_found" ? "not_found" : e.code === "invalid" ? "bad_request" : "conflict";
    return { code, message: e.message };
  }
  const message = e instanceof Error ? e.message : typeof e === "string" ? e : "The desktop failed to handle the request";
  return { code: "internal", message: message.slice(0, 500) || "The desktop failed to handle the request" };
}

const sameFolder = (a: string, b: string) => a.replace(/[\\/]+$/, "").toLowerCase() === b.replace(/[\\/]+$/, "").toLowerCase();

function perToken(info: ModelInfo | undefined, which: "prompt" | "completion"): string | undefined {
  if (!info) return undefined;
  const raw = info.pricing?.[which];
  if (typeof raw === "string" && raw) return raw;
  const perM = which === "prompt" ? info.price?.input : info.price?.output;
  if (typeof perM !== "number" || !Number.isFinite(perM)) return undefined;
  return String(perM / 1_000_000);
}

export function modelLite(ref: string, info: ModelInfo | undefined): ModelLite {
  const m: ModelLite = {
    id: ref,
    name: info?.name || ref.slice(ref.indexOf(":") + 1) || ref,
    vision: !!info?.caps?.input?.includes("image"),
    tools: !!info?.caps?.tools,
    reasoning: !!info?.caps?.reasoning,
  };
  const ctx = info?.caps?.contextLength ?? info?.context_length;
  if (typeof ctx === "number") m.contextLength = ctx;
  const pp = perToken(info, "prompt");
  if (pp !== undefined) m.promptPrice = pp;
  const cp = perToken(info, "completion");
  if (cp !== undefined) m.completionPrice = cp;
  return m;
}

/** Model search: every whitespace-separated term must appear in the ref or the name. */
export function searchModels(list: ModelInfo[], query: string, limit: number): ModelInfo[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return list.slice(0, limit);
  const scored: { m: ModelInfo; s: number }[] = [];
  for (const m of list) {
    const hay = `${m.ref} ${m.name}`.toLowerCase();
    if (!terms.every((t) => hay.includes(t))) continue;
    const name = m.name.toLowerCase();
    const s = (name.startsWith(terms[0]) ? 0 : 2) + (m.ref.toLowerCase().includes(terms[0]) ? 0 : 1) + name.length / 1000;
    scored.push({ m, s });
  }
  scored.sort((a, b) => a.s - b.s);
  return scored.slice(0, limit).map((x) => x.m);
}

function toAttachments(list: UploadAttachment[] | undefined, uid: () => string): Attachment[] {
  return (list ?? []).map((a) => {
    const size = a.dataUrl ? Math.floor(((a.dataUrl.length - a.dataUrl.indexOf(",") - 1) * 3) / 4) : (a.text ?? "").length;
    const out: Attachment = { id: uid(), kind: a.kind, name: a.name, mime: a.mime, size };
    if (a.dataUrl) out.dataUrl = a.dataUrl;
    if (a.text !== undefined) out.text = a.text;
    return out;
  });
}

const MAX_DIR_ENTRIES = 2000;
const READ_MAX_BYTES = 512 * 1024;

/**
 * The request router. `handle()` validates, enforces read-only (defense in depth after Rust) and caps, then runs
 * the handler. It never throws: the result is either `{ok:true, data}` or `{ok:false, error}`.
 */
export function createHandlers(deps: BridgeDeps) {
  /** devices whose first send into a conversation was already checked against the escalation caps */
  const sendChecked = new Set<string>();
  /** clientMsgId → result (retries after a dropped socket must not send twice) */
  const recentSends = new Map<string, ResponseMap["chat.send"]>();

  const caps = () => capsOf(deps.settings());

  function conv(id: string): Conversation {
    const c = deps.convs()[id];
    if (!c || c.incognito) throw new RemoteFault("not_found", "That conversation no longer exists");
    return c;
  }

  async function loaded(convId: string): Promise<MessagesEntry> {
    await deps.ensureMessages(convId);
    const e = deps.messages(convId);
    if (!e || e.status === "error") throw new RemoteFault("internal", "Couldn't load this conversation's messages");
    return e;
  }

  function workspaceOf(c: Conversation): string {
    if (!c.workspace) throw new RemoteFault("bad_request", "This conversation has no folder");
    return c.workspace;
  }

  function counts(convId: string): number {
    let n = 0;
    const a = deps.approvals();
    for (const k in a) if (a[k].convId === convId) n++;
    return n;
  }

  function qCounts(convId: string): number {
    let n = 0;
    const q = deps.questions?.();
    if (q) for (const k in q) if (q[k].convId === convId) n++;
    return n;
  }

  function summary(c: Conversation) {
    return summarize(c, deps.summaryContext(), deps.runs()[c.id], counts(c.id), qCounts(c.id));
  }

  function remoteToast(text: string, level: "info" | "warn" | "error" = "error"): void {
    deps.emit([{ type: "toast", text, level }]);
  }

  /** background work whose failure is reported to the phones as a toast */
  function background(what: string, p: Promise<unknown>): void {
    p.catch((e) => remoteToast(`${what}: ${toRemoteError(e).message}`));
  }

  /** escalation clamp before a device's first send into a conversation (§3.4) */
  function checkBeforeFirstSend(c: Conversation, device: DeviceRef): void {
    const key = `${device.id}\u0000${c.id}`;
    if (sendChecked.has(key)) return;
    sendChecked.add(key);
    const cp = caps();
    if (!needsClamp({ agentMode: c.agentMode, tools: c.tools }, cp)) return;
    deps.updateConversation(c.id, (x) => clampForDevice(x, cp), { touch: false });
    deps.notifyDesktop(`Full access and computer use were turned off in "${c.title}" for ${device.name}`, { convId: c.id });
  }

  const via = (d: DeviceRef) => ({ deviceId: d.id, deviceName: d.name });

  async function sendText(convId: string, text: string, atts: UploadAttachment[] | undefined, device: DeviceRef): Promise<ResponseMap["chat.send"]> {
    // slash commands act on the phone's conversation (§4.9); only the remote-safe subset runs
    if (text.startsWith("/") && !atts?.length) {
      const s = deps.slash(text.trim());
      if (s) {
        if (!s.remoteSafe) throw new RemoteFault("forbidden", `/${s.name} isn't available remotely`);
        const ok = deps.engine().runSlash(convId, text.trim(), "remote");
        background(`/${s.name}`, ok.then((r) => (r ? undefined : Promise.reject(new Error("the command didn't run")))));
        return { slash: true };
      }
    }
    const r = await deps.engine().send(convId, { text, attachments: toAttachments(atts, deps.uid), via: via(device) }, { whenBusy: "queue" });
    if ("queued" in r && r.queued) return { queued: true, queuedId: r.queuedId };
    return { messageId: r.messageId };
  }

  const handlers: { [K in RequestKind]: Handler<K> } = {
    sync: () => {
      const all = deps.convs();
      const ctx = deps.summaryContext();
      const runs = deps.runs();
      const appr = deps.approvals();
      const quest = deps.questions?.() ?? {};
      const n = new Map<string, number>();
      for (const k in appr) n.set(appr[k].convId, (n.get(appr[k].convId) ?? 0) + 1);
      const qn = new Map<string, number>();
      for (const k in quest) qn.set(quest[k].convId, (qn.get(quest[k].convId) ?? 0) + 1);
      const list = Object.values(all).filter((c) => !c.incognito);
      list.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || b.updatedAt - a.updatedAt);
      const conversations = list.map((c) => summarize(c, ctx, runs[c.id], n.get(c.id) ?? 0, qn.get(c.id) ?? 0));
      const streaming = list.filter((c) => isRunning(runs[c.id])).map((c) => c.id);
      const approvals = Object.values(appr)
        .filter((a) => all[a.convId] && !all[a.convId].incognito)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((a) => approvalInfo(a, all[a.convId].title));
      const questions = Object.values(quest)
        .filter((q) => all[q.convId] && !all[q.convId].incognito)
        .sort((a, b) => a.createdAt - b.createdAt)
        .map((q) => questionInfo(q, all[q.convId].title));
      const s = deps.settings();
      return { conversations, streaming, approvals, questions, settings: publicSettings(s, { assistants: deps.assistants(), dark: deps.darkTheme() }) };
    },

    "conv.get": async (p) => {
      const c = conv(p.convId);
      const e = await loaded(c.id);
      const cur = deps.convs()[c.id] ?? c;
      const { messages, hasMore } = sliceMessages(c.id, e, cur.currentLeafId, deps.mem, {
        limit: p.limit ?? LIMITS.convGetDefault,
        before: p.before,
        live: deps.live,
      });
      return { conv: detail(cur, deps.summaryContext(), deps.runs()[c.id], counts(c.id), qCounts(c.id)), messages, hasMore };
    },

    "msg.full": async (p) => {
      conv(p.convId);
      const e = await loaded(p.convId);
      const m = e.byId[p.msgId];
      if (!m) throw new RemoteFault("not_found", "That message no longer exists");
      const sib = siblingLookup(e.byId)(m);
      return { message: sanitizeMessage(m, currentRev(deps.mem, m.id), { convId: p.convId, full: true, siblings: sib, live: m.pending ? deps.live(m.id) : undefined }) };
    },

    "models.list": (p) => {
      const s = deps.settings();
      const { list, byRef } = deps.models();
      const limit = p.limit ?? LIMITS.modelsDefault;
      const lite = (ref: string) => modelLite(ref, byRef[ref]);
      const hidden = new Set(s.hiddenModels ?? []);
      const favorites = (s.favorites ?? []).slice(0, 30).map(lite);
      const recent = (s.recentModels ?? []).filter((r) => !(s.favorites ?? []).includes(r)).slice(0, 12).map(lite);
      const results = searchModels(list.filter((m) => !hidden.has(m.ref)), p.query ?? "", limit).map((m) => modelLite(m.ref, m));
      return { favorites, recent, results };
    },

    "files.list": async (p) => {
      const root = workspaceOf(conv(p.convId));
      const path = safeRelPath(p.path, true);
      const entries = await deps.call<DirEntry[]>("list_dir_entries", { root, path });
      return { entries: (entries ?? []).slice(0, MAX_DIR_ENTRIES) };
    },

    "files.read": async (p) => {
      const root = workspaceOf(conv(p.convId));
      const path = safeRelPath(p.path, false);
      const [r] = await deps.call<{ path: string; inside: boolean; exists: boolean; is_dir: boolean }[]>("preflight_paths", { root, paths: [path] });
      if (!r || !r.inside) throw new RemoteFault("forbidden", "Only files inside the conversation's folder can be opened");
      if (!r.exists) throw new RemoteFault("not_found", "No such file");
      if (r.is_dir) throw new RemoteFault("bad_request", "That's a folder");
      const fp = await deps.call<{ kind: string; text: string | null; dataUrl: string | null; size: number; truncated: boolean }>("file_preview", {
        root,
        path: r.path,
        maxBytes: READ_MAX_BYTES,
        pages: null,
      });
      if (fp.kind === "image" && fp.dataUrl && !/^data:image\/svg/i.test(fp.dataUrl)) {
        return { path, text: "", truncated: false, size: fp.size, image: fp.dataUrl, kind: "image" };
      }
      if (fp.kind === "binary") return { path, text: "This is a binary file and can't be shown here.", truncated: false, size: fp.size, kind: "binary" };
      if (fp.kind === "too-large") return { path, text: "This file is too large to show here.", truncated: true, size: fp.size, kind: "too-large" };
      const text = fp.text ?? "";
      return { path, text, truncated: !!fp.truncated, size: fp.size, kind: fp.kind };
    },

    "files.search": async (p) => {
      const root = workspaceOf(conv(p.convId));
      if (!p.query.trim()) return { paths: [] };
      const paths = await deps.call<string[]>("list_files_json", { root, query: p.query, limit: 30 });
      return { paths: (paths ?? []).slice(0, 30) };
    },

    "chat.send": async (p, device) => {
      const key = p.clientMsgId ? `${device.id}\u0000${p.clientMsgId}` : null;
      if (key && recentSends.has(key)) return recentSends.get(key) as ResponseMap["chat.send"];
      const c = conv(p.convId);
      checkBeforeFirstSend(c, device);
      const r = await sendText(c.id, p.text, p.attachments, device);
      if (key) {
        recentSends.set(key, r);
        if (recentSends.size > 200) recentSends.delete(recentSends.keys().next().value as string);
      }
      return r;
    },

    "chat.new": async (p, device) => {
      const s = deps.settings();
      const cp = caps();
      const init: Partial<Conversation> = { mode: p.mode };
      if (p.mode === "workspace") {
        if (p.workspace) {
          const ws = s.workspaces.find((w) => sameFolder(w.path, p.workspace as string));
          if (!ws) throw new RemoteFault("forbidden", "Only folders opened recently on the PC can be used");
          init.workspace = ws.path;
        } else if (!s.workspaces.length) throw new RemoteFault("bad_request", "Open a folder on your PC first");
      }
      if (p.assistantId) {
        if (!deps.assistants().some((a) => a.id === p.assistantId)) throw new RemoteFault("not_found", "That assistant no longer exists");
        init.assistantId = p.assistantId;
      }
      if (p.projectId) {
        if (!deps.projectExists(p.projectId)) throw new RemoteFault("not_found", "That project no longer exists");
        init.projectId = p.projectId;
      }
      // The phone pre-fills the global defaults; treat those as "not chosen" so assistant/project/workspace defaults win.
      if (p.model && p.model !== s.defaultModels.chat && p.model !== s.defaultModels.workspace) {
        if (!p.model.includes(":")) throw new RemoteFault("bad_request", "Unknown model");
        init.model = p.model;
      }
      if (p.agentMode && p.agentMode !== s.defaultAgentMode) {
        if (!modeAllowed(p.agentMode, cp)) throw new RemoteFault("forbidden", "Full access is turned off for remote devices");
        init.agentMode = p.agentMode;
      }
      // resolve all defaults, then clamp (post-defaults, §3.4/§4.9)
      const resolved = deps.resolveNewConversation(init);
      const clamped = clampForDevice({ agentMode: resolved.agentMode, tools: resolved.tools }, cp);
      if (clamped.agentMode !== resolved.agentMode) init.agentMode = clamped.agentMode;
      if (clamped.tools !== resolved.tools) init.tools = clamped.tools;
      const c = deps.newConversation(init);
      sendChecked.add(`${device.id}\u0000${c.id}`);
      if (!p.text?.trim() && !p.attachments?.length) return { convId: c.id };
      const r = await sendText(c.id, p.text ?? "", p.attachments, device);
      return r.messageId ? { convId: c.id, messageId: r.messageId } : { convId: c.id };
    },

    "chat.stop": (p) => {
      conv(p.convId);
      deps.engine().stop(p.convId);
      return {};
    },

    "chat.regenerate": async (p, device) => {
      const c = conv(p.convId);
      if (deps.engine().isRunning(c.id)) throw new RemoteFault("busy", "A reply is still running in this chat");
      const e = await loaded(c.id);
      let target = p.messageId;
      if (!target) {
        const path = pathTo(e.byId, c.currentLeafId);
        target = [...path].reverse().find((m) => m.role === "assistant")?.id ?? path[path.length - 1]?.id;
      }
      if (!target || !e.byId[target]) throw new RemoteFault("not_found", "Nothing to regenerate");
      checkBeforeFirstSend(c, device);
      await deps.engine().regenerate(c.id, target);
      return {};
    },

    "chat.continue": async (p, device) => {
      const c = conv(p.convId);
      if (deps.engine().isRunning(c.id)) throw new RemoteFault("busy", "A reply is still running in this chat");
      checkBeforeFirstSend(c, device);
      await deps.engine().continue(c.id);
      return {};
    },

    "chat.compact": (p) => {
      const c = conv(p.convId);
      if (deps.engine().isRunning(c.id)) throw new RemoteFault("busy", "Stop the current reply first");
      background("Compact", deps.engine().compact(c.id, p.focus));
      return {};
    },

    "approval.decide": (p, device) => {
      const a = deps.approvals()[p.callId];
      if (p.decision === "always" && !caps().allowAlways) throw new RemoteFault("forbidden", "\"Always allow\" is turned off for remote devices");
      if (!a) return { applied: false };
      const c = deps.convs()[a.convId];
      if (!c || c.incognito) return { applied: false };
      const applied = deps.engine().decide(p.callId, p.decision, device.name);
      if (applied) {
        const verb = p.decision === "deny" ? "denied" : "approved";
        deps.notifyDesktop(`${device.name} ${verb} ${a.title || a.toolName}`, { convId: a.convId });
      }
      return { applied };
    },

    "question.answer": (p, device) => {
      const qs = deps.questions?.() ?? {};
      const q = qs[p.callId];
      if (!q) return { applied: false };
      const c = deps.convs()[q.convId];
      if (!c || c.incognito) return { applied: false };
      deps.engine().answerQuestion(p.callId, p.answers, device.name);
      deps.notifyDesktop(
        p.answers === null ? `${device.name} dismissed a question in "${c.title}"` : `${device.name} answered a question in "${c.title}"`,
        { convId: q.convId },
      );
      return { applied: true };
    },

    "tool.kill": async (p) => {
      const c = conv(p.convId);
      const e = await loaded(c.id);
      let running = false;
      for (const k in e.byId) {
        const m = e.byId[k];
        if (m.role === "tool" && m.toolCallId === p.callId && m.toolStatus === "running") running = true;
      }
      if (!running) throw new RemoteFault("not_found", "That command isn't running");
      deps.engine().killTool(c.id, p.callId);
      return {};
    },

    "tool.undo": async (p) => {
      const c = conv(p.convId);
      const e = await loaded(c.id);
      const m = e.byId[p.messageId];
      if (!m || m.role !== "tool") throw new RemoteFault("not_found", "That change no longer exists");
      if (m.undone) return {};
      if (!m.toolMeta || (typeof m.toolMeta.path !== "string" && typeof m.toolMeta.to !== "string")) throw new RemoteFault("bad_request", "This step didn't change a file");
      await deps.engine().undoChange(c.id, m.id);
      return {};
    },

    "conv.update": (p) => {
      const c = conv(p.convId);
      const cp = caps();
      const patch = p.patch;
      if (patch.agentMode && !modeAllowed(patch.agentMode, cp)) throw new RemoteFault("forbidden", "Full access is turned off for remote devices");
      if (patch.tools?.computer && !cp.allowEscalation) throw new RemoteFault("forbidden", "Computer use is turned off for remote devices");
      if (patch.model !== undefined && !patch.model.includes(":")) throw new RemoteFault("bad_request", "Unknown model");
      if (patch.archived !== undefined) deps.setArchived([c.id], patch.archived);
      const rest = { ...patch };
      delete rest.archived;
      if (Object.keys(rest).length) {
        deps.updateConversation(
          c.id,
          (x) => {
            const next: Conversation = { ...x };
            if (rest.title !== undefined) {
              next.title = rest.title;
              next.titleSource = "user";
            }
            if (rest.model !== undefined) next.model = rest.model;
            if (rest.agentMode !== undefined) next.agentMode = rest.agentMode as AgentMode;
            if (rest.pinned !== undefined) {
              if (rest.pinned) next.pinned = true;
              else delete next.pinned;
            }
            if (rest.tools) next.tools = { ...x.tools, ...rest.tools };
            return next;
          },
          { touch: false },
        );
      }
      const cur = deps.convs()[c.id] ?? c;
      return { conv: summary(cur) };
    },

    "chat.version": async (p) => {
      const c = conv(p.convId);
      if (deps.engine().isRunning(c.id)) throw new RemoteFault("busy", "Wait for the reply to finish");
      const e = await loaded(c.id);
      if (!e.byId[p.msgId]) throw new RemoteFault("not_found", "That message no longer exists");
      deps.selectSibling(c.id, p.msgId, p.dir);
      return {};
    },

    "plan.decide": async (p, device) => {
      const c = conv(p.convId);
      if (p.decision === "revise") {
        await deps.engine().revisePlan(c.id, p.feedback ?? "");
        return {};
      }
      if (!c.plan || c.plan.status !== "pending") throw new RemoteFault("conflict", "There's no plan waiting for approval");
      const mode = planApprovalMode(p.decision, caps());
      // the plan's conversation may carry escalated tools from its defaults: clamp before it runs
      checkBeforeFirstSend(c, device);
      await deps.engine().approvePlan(c.id, mode, p.feedback);
      deps.notifyDesktop(`${device.name} approved the plan in "${c.title}"`, { convId: c.id });
      return {};
    },

    "blob.get": async (p) => {
      conv(p.convId);
      const e = await loaded(p.convId);
      const m = e.byId[p.msgId];
      if (!m) throw new RemoteFault("not_found", "No such blob");
      let ref: string | undefined;
      if (p.slot === "img") ref = m.images?.[p.index];
      else if (p.slot === "tool") ref = m.toolImages?.[p.index];
      else {
        const a = m.attachments?.[p.index];
        ref = a && a.kind !== "text" ? a.dataUrl ?? a.thumbRef : undefined;
      }
      if (!ref || !(ref.startsWith("rcblob:") || ref.startsWith("data:"))) throw new RemoteFault("not_found", "No such blob");
      const dataUrl = await deps.resolveBlob(ref);
      if (!dataUrl.startsWith("data:")) throw new RemoteFault("not_found", "No such blob");
      return { dataUrl };
    },
  };

  async function handle(req: { kind: string; payload: unknown; device: DeviceRef }): Promise<{ ok: true; data: unknown } | { ok: false; error: RemoteError }> {
    try {
      const payload = validateRequest(req.kind, req.payload);
      const kind = req.kind as RequestKind;
      if (req.device.readOnly) {
        if (WRITE_KINDS.has(kind)) throw new RemoteFault("read_only", "This device is view-only");
        if (STOP_KINDS.has(kind) && !caps().readOnlyCanStop) throw new RemoteFault("read_only", "This device is view-only");
      }
      const h = handlers[kind] as Handler<RequestKind>;
      const data = await h(payload, req.device);
      return { ok: true, data };
    } catch (e) {
      return { ok: false, error: toRemoteError(e) };
    }
  }

  return { handle, handlers };
}
