// The live remote bridge (lazy chunk, loaded when remote control is on or a remote UI opens).
// - answers `remote:request` through handlers.ts and `remote_reply`
// - turns store changes into protocol events (diff.ts) and engine deltas into msg.delta, batched into `remote_emit`
//   on a MessageChannel macrotask (no timers, so it keeps streaming while the window is hidden or minimized)
// - starts/stops the Rust server from settings.remote, holds a Web Lock while it runs, stops it before quit
import type { Assistant, RemoteSettings, Settings, StreamDelta } from "../core/types";
import { engine, hasEngine, type EngineEvent } from "../core/engine";
import { uid } from "../core/format";
import {
  remoteAudit,
  remoteClosePairing,
  remoteConfirmDevice,
  remoteConfirmReconnect,
  remoteDevices,
  remoteInterfaces,
  remoteOpenPairing,
  remoteRevoke,
  remoteRevokeAll,
  remoteStart,
  remoteStatus,
  remoteStop,
  remoteUpdateConfig,
  type AuditEntry,
  type NetIface,
  type Pairing,
  type RemoteConfig,
  type RemoteStatus,
} from "../core/rust";
import { call, errorText, isTauri, listen } from "../core/tauri";
import { catalogStore } from "../providers/catalog";
import {
  ensureMessages,
  newConversation,
  pinMessages,
  registerBeforeQuit,
  resolveBlobForApi,
  resolveNewConversation,
  selectSibling,
  setActive,
  setArchived,
  updateConversation,
  updateSettings,
} from "../state/actions";
import { BUILTIN_ASSISTANTS } from "../state/builtins";
import { convStore, libraryStore, msgStore, runStore, settingsStore } from "../state/stores";
import { streamStore } from "../state/stream";
import { findSlash, parseSlash } from "../ui/registry/commands";
import { toast } from "../ui/registry/toastStore";
import { createDiffMemory, diffState, type LiveLike, type RemoteSnapshot, type SummaryContext } from "./diff";
import { createHandlers, type BridgeDeps } from "./handlers";
import type { BridgeRequest, PairRequest, ReconnectRequest, RemoteEvent, RToolCall, SubscriptionsNotice } from "./protocol";
import { patchRemote, remoteStore, type RemoteDeviceInfo } from "./store";

/* ───────────────────────── config */

export function toConfig(r: RemoteSettings): RemoteConfig {
  return {
    bind: [...r.bind],
    port: r.port,
    requireConfirm: r.requireConfirm,
    allowAlways: r.allowAlways,
    allowEscalation: r.allowEscalation,
    readOnlyCanStop: r.readOnlyCanStop,
    keepAwake: r.keepAwake,
    extraHosts: [...r.extraHosts],
    behindProxy: r.behindProxy,
    idleExpiryDays: r.idleExpiryDays,
    maxDevices: r.maxDevices,
  };
}

function sameConfig(a: RemoteSettings, b: RemoteSettings): boolean {
  return JSON.stringify(toConfig(a)) === JSON.stringify(toConfig(b));
}

/** Recommended bind: the first LAN address plus loopback (P06 netif::default_bind). */
export function defaultBind(ifaces: NetIface[]): string[] {
  const lan = ifaces.find((i) => i.kind === "lan");
  return lan ? [lan.ip, "127.0.0.1"] : ["127.0.0.1"];
}

/* ───────────────────────── summary context and snapshots */

let ctxMemo: { lib: unknown; mcp: unknown; mode: unknown; value: SummaryContext } | null = null;

function summaryContext(): SummaryContext {
  const lib = libraryStore.get();
  const s = settingsStore.get();
  if (ctxMemo && ctxMemo.lib === lib && ctxMemo.mcp === s.mcpServers && ctxMemo.mode === s.defaultAgentMode) return ctxMemo.value;
  const assistants: SummaryContext["assistants"] = {};
  for (const a of BUILTIN_ASSISTANTS) assistants[a.id] = { name: a.name, emoji: a.emoji };
  for (const id in lib.assistants) assistants[id] = { name: lib.assistants[id].name, emoji: lib.assistants[id].emoji };
  const projects: SummaryContext["projects"] = {};
  for (const id in lib.projects) projects[id] = { name: lib.projects[id].name };
  const value: SummaryContext = {
    assistants,
    projects,
    mcpEnabled: (s.mcpServers ?? []).filter((m) => m.enabled).map((m) => m.id),
    defaultAgentMode: s.defaultAgentMode,
  };
  ctxMemo = { lib, mcp: s.mcpServers, mode: s.defaultAgentMode, value };
  return value;
}

function allAssistants(): Assistant[] {
  const lib = libraryStore.get().assistants;
  const out = new Map<string, Assistant>();
  for (const a of BUILTIN_ASSISTANTS) out.set(a.id, a);
  for (const id in lib) out.set(id, lib[id]);
  return [...out.values()].sort((a, b) => Number(!!a.builtIn) - Number(!!b.builtIn) || a.name.localeCompare(b.name));
}

const live = (msgId: string): LiveLike | undefined => {
  const l = streamStore.get(msgId);
  return l ? { content: l.content, reasoning: l.reasoning, toolCalls: l.toolCalls } : undefined;
};

function snapshot(): RemoteSnapshot {
  const runs = runStore.get();
  return { convs: convStore.get().byId, msgs: msgStore.get().byConv, runs: runs.runs, approvals: runs.approvals, questions: runs.questions ?? {}, ctx: summaryContext(), live };
}

function darkTheme(): boolean {
  const d = (globalThis as { document?: Document }).document;
  const t = d?.documentElement?.dataset?.theme;
  if (t === "light") return false;
  if (t === "dark") return true;
  const mm = (globalThis as { matchMedia?: (q: string) => MediaQueryList }).matchMedia;
  return mm ? mm("(prefers-color-scheme: dark)").matches : true;
}

/* ───────────────────────── desktop notifications */

function notifyDesktop(text: string, open?: { convId: string }): void {
  toast.show(open ? { text, action: { label: "Open", run: () => void setActive(open.convId) } } : { text });
}

/* ───────────────────────── bridge state */

const mem = createDiffMemory();
let subs = new Set<string>();
let running = false;
let prev: RemoteSnapshot | null = null;
let dirty = false;
let scheduled = false;
let queue: RemoteEvent[] = [];
let channel: MessageChannel | null = null;
let storeUnsubs: (() => void)[] = [];
let engineUnsub: (() => void) | null = null;
let lockRelease: (() => void) | null = null;

function emitNow(events: RemoteEvent[]): void {
  if (!events.length || !running) return;
  // remote_emit is a sync command (ordered on the main thread); keep each IPC message moderate
  for (let i = 0; i < events.length; i += 200) {
    call("remote_emit", { events: events.slice(i, i + 200) }).catch((e) => console.warn("[remote] emit failed", e));
  }
}

function flush(): void {
  scheduled = false;
  if (!running) {
    queue = [];
    dirty = false;
    return;
  }
  attachEngine();
  let events: RemoteEvent[] = [];
  if (dirty || !prev) {
    dirty = false;
    const next = snapshot();
    if (prev) {
      try {
        events = diffState(prev, next, subs, mem);
      } catch (e) {
        console.error("[remote] diff failed", e);
      }
    } else diffState(next, next, subs, mem); // baseline for subscribed conversations
    prev = next;
  }
  if (queue.length) {
    events = events.concat(queue);
    queue = [];
  }
  emitNow(events);
}

function schedule(): void {
  if (scheduled) return;
  scheduled = true;
  if (!channel && typeof MessageChannel !== "undefined") {
    channel = new MessageChannel();
    channel.port1.onmessage = () => {
      if (scheduled) flush();
    };
  }
  if (channel) channel.port2.postMessage(0);
  else queueMicrotask(() => scheduled && flush());
}

function markDirty(): void {
  dirty = true;
  schedule();
}

/** Flush synchronously (before a reply, so its state changes reach the phone first). */
function flushNow(): void {
  if (scheduled || dirty || queue.length) flush();
}

/* deltas: merged per message and field while they wait for the next macrotask */

function wireCalls(calls: StreamDelta["toolCalls"]): RToolCall[] {
  return (calls ?? []).map((tc) => {
    const args = tc.function?.arguments ?? "";
    const r: RToolCall = { id: tc.id, name: tc.function?.name ?? "", arguments: args.length > 8192 ? args.slice(0, 8192) : args };
    if (args.length > 8192) r.truncated = true;
    return r;
  });
}

function queueText(convId: string, msgId: string, field: "content" | "reasoning", offset: number, text: string): void {
  const last = queue[queue.length - 1];
  if (last && last.type === "msg.delta" && "field" in last && last.msgId === msgId && last.field === field && last.offset + last.text.length === offset) {
    last.text += text;
    return;
  }
  queue.push({ type: "msg.delta", convId, msgId, field, offset, text });
}

function onEngine(e: EngineEvent): void {
  switch (e.type) {
    case "delta": {
      if (!running || !subs.has(e.convId)) return;
      const d = e.delta;
      if (d.reasoning) queueText(e.convId, e.msgId, "reasoning", e.offsets.reasoning, d.reasoning);
      if (d.content) queueText(e.convId, e.msgId, "content", e.offsets.content, d.content);
      if (d.toolCalls) {
        const last = queue[queue.length - 1];
        const ev: RemoteEvent = { type: "msg.delta", convId: e.convId, msgId: e.msgId, toolCalls: wireCalls(d.toolCalls) };
        if (last && last.type === "msg.delta" && "toolCalls" in last && last.msgId === e.msgId) queue[queue.length - 1] = ev;
        else queue.push(ev);
      }
      schedule();
      return;
    }
    case "approval:remove":
      mem.outcomes.set(e.callId, { outcome: e.outcome, by: e.by });
      markDirty();
      return;
    case "question:remove":
      mem.questionOutcomes.set(e.callId, { cancelled: e.cancelled });
      markDirty();
      return;
    case "notice":
      if (running && e.convId && subs.has(e.convId)) {
        queue.push({ type: "toast", text: e.text, level: e.level });
        schedule();
      }
      return;
    default:
      markDirty();
  }
}

function attachEngine(): void {
  if (engineUnsub || !hasEngine()) return;
  engineUnsub = engine().on(onEngine);
}

function startDiff(): void {
  if (storeUnsubs.length) return;
  prev = null;
  for (const st of [convStore, msgStore, runStore, libraryStore, settingsStore] as { subscribe(fn: () => void): () => void }[]) {
    storeUnsubs.push(st.subscribe(markDirty));
  }
  attachEngine();
  markDirty();
}

function stopDiff(): void {
  for (const u of storeUnsubs.splice(0)) u();
  engineUnsub?.();
  engineUnsub = null;
  queue = [];
  prev = null;
  for (const id of subs) pinMessages(id, "remote", false);
  subs = new Set();
  mem.subs = new Set();
}

/* ───────────────────────── Web Lock (exempts the page from intensive timer throttling, §2.6) */

function acquireLock(): void {
  if (lockRelease) return;
  const locks = (globalThis as { navigator?: { locks?: LockManager } }).navigator?.locks;
  if (!locks) return;
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => (release = r));
  lockRelease = release;
  locks.request("routerchat-remote", () => held).catch(() => undefined);
}

function releaseLock(): void {
  lockRelease?.();
  lockRelease = null;
}

/* ───────────────────────── request handling */

const deps: BridgeDeps = {
  engine,
  convs: () => convStore.get().byId,
  messages: (id) => msgStore.get().byConv[id],
  ensureMessages,
  runs: () => runStore.get().runs,
  approvals: () => runStore.get().approvals,
  questions: () => runStore.get().questions ?? {},
  settings: () => settingsStore.get(),
  summaryContext,
  assistants: allAssistants,
  projectExists: (id) => !!libraryStore.get().projects[id],
  live,
  resolveNewConversation: (init) => resolveNewConversation(init),
  newConversation: (init) => newConversation(init, { activate: false }),
  updateConversation,
  setArchived,
  selectSibling,
  resolveBlob: resolveBlobForApi,
  call: (cmd, args) => call(cmd, args),
  models: () => {
    const c = catalogStore.get();
    return { list: c.models, byRef: c.byRef };
  },
  slash: (text) => {
    const p = parseSlash(text);
    if (!p) return undefined;
    const def = findSlash(p.name);
    if (!def?.slash) return undefined;
    return { name: def.slash.name, remoteSafe: !!def.slash.remoteSafe };
  },
  notifyDesktop,
  emit: (events) => {
    queue.push(...events);
    schedule();
  },
  mem,
  darkTheme,
  uid,
  now: () => Date.now(),
};

const handlers = createHandlers(deps);

async function onRequest(req: BridgeRequest): Promise<void> {
  const r = await handlers.handle({ kind: req.kind, payload: req.payload, device: req.device });
  try {
    flushNow();
  } catch (e) {
    console.error("[remote] flush failed", e);
  }
  const args = r.ok ? { reqId: req.reqId, ok: true, data: r.data ?? {}, error: null } : { reqId: req.reqId, ok: false, data: null, error: r.error };
  call("remote_reply", args).catch((e) => console.warn("[remote] reply failed", e));
}

function onSubscriptions(n: SubscriptionsNotice): void {
  const next = new Set((n.convIds ?? []).slice(0, 64));
  for (const id of subs) if (!next.has(id)) pinMessages(id, "remote", false);
  for (const id of next) {
    if (subs.has(id)) continue;
    pinMessages(id, "remote", true);
    ensureMessages(id).then(markDirty, () => undefined);
  }
  subs = next;
  patchRemote({ clients: n.clients ?? 0 });
  markDirty();
}

/* ───────────────────────── Rust events */

function onStatus(st: RemoteStatus): void {
  patchRemote({ status: st });
  if (!st.running && running) {
    // stopped from Rust's side (e.g. shutdown): detach
    running = false;
    stopDiff();
    releaseLock();
  }
}

function onPairRequest(p: PairRequest): void {
  if (remoteStore.get().pairDialogOpen) {
    patchRemote({ pairRequest: p });
    return;
  }
  // pairing is only open while the dialog shows; anything else is denied (remote-control.md §10)
  remoteConfirmDevice(p.pendingId, false, false).catch(() => undefined);
}

function onAudit(e: AuditEntry): void {
  patchRemote((s) => ({ audit: [e, ...s.audit].slice(0, 200) }));
  switch (e.action) {
    case "connect":
      if (e.device) toast.show({ text: `${e.device} connected`, tone: "neutral" });
      break;
    case "paired":
      patchRemote({ pairEvent: { kind: "paired", device: e.device, detail: e.detail, at: Date.now() }, pairRequest: null });
      void refreshDevices();
      break;
    case "pair-denied":
      patchRemote({ pairEvent: { kind: "denied", device: e.device, detail: e.detail, at: Date.now() }, pairRequest: null });
      break;
    case "pairing-burned":
      patchRemote({ pairEvent: { kind: "burned", device: e.device, detail: e.detail, at: Date.now() } });
      break;
    case "revoked":
    case "device-update":
    case "disconnect":
    case "reconnect-allowed":
      void refreshDevices();
      break;
  }
}

function onReconnect(r: ReconnectRequest): void {
  patchRemote((s) => ({ reconnects: [...s.reconnects.filter((x) => x.deviceId !== r.deviceId), r] }));
}

let attached: Promise<void> | null = null;
let unlisten: (() => void)[] = [];
let quitUnreg: (() => void) | null = null;

/** Attaches the Tauri listeners once and marks the bridge ready. Safe to call repeatedly. */
export function attachBridge(): Promise<void> {
  if (attached) return attached;
  attached = (async () => {
    if (!isTauri()) return;
    const subsP = [
      listen<BridgeRequest>("remote:request", (r) => void onRequest(r)),
      listen<SubscriptionsNotice>("remote:subscriptions", onSubscriptions),
      listen<RemoteStatus>("remote:status", onStatus),
      listen<PairRequest>("remote:pair-request", onPairRequest),
      listen<AuditEntry>("remote:audit", onAudit),
      listen<ReconnectRequest>("remote:reconnect-request", onReconnect),
    ];
    unlisten = await Promise.all(subsP);
    quitUnreg = registerBeforeQuit(async () => {
      if (!running && !remoteStore.get().status?.running) return;
      running = false;
      stopDiff();
      releaseLock();
      await remoteStop().catch(() => undefined);
    });
    await call("remote_bridge_ready", { ready: true }).catch(() => undefined);
    const st = await remoteStatus().catch(() => null);
    if (st) {
      patchRemote({ status: st });
      if (st.running && settingsStore.get().remote.enabled) activate();
    }
  })();
  return attached;
}

/** Detaches everything (HMR / app teardown). */
export function detachBridge(): void {
  for (const u of unlisten.splice(0)) u();
  quitUnreg?.();
  quitUnreg = null;
  running = false;
  stopDiff();
  releaseLock();
  if (attached && isTauri()) call("remote_bridge_ready", { ready: false }).catch(() => undefined);
  attached = null;
}

function activate(): void {
  if (running) return;
  running = true;
  acquireLock();
  startDiff();
}

/* ───────────────────────── lifecycle (serialized) */

let chain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const p = chain.then(fn, fn);
  chain = p.catch(() => undefined);
  return p;
}

async function startServer(): Promise<void> {
  await attachBridge();
  if (!isTauri()) {
    patchRemote({ error: "Remote control works only in the RouterChat desktop app." });
    return;
  }
  // already running (webview reload while the server kept serving): attachBridge re-activated it
  if (running) return;
  patchRemote({ busy: true, error: null });
  try {
    let r = settingsStore.get().remote;
    if (!r.bind.length) {
      const ifaces = await remoteInterfaces().catch(() => [] as NetIface[]);
      patchRemote({ interfaces: ifaces });
      const bind = defaultBind(ifaces);
      updateSettings((s) => ({ ...s, remote: { ...s.remote, bind } }));
      r = settingsStore.get().remote;
    }
    const st = await remoteStart(toConfig(r));
    patchRemote({ status: st, error: st.error ?? null });
    activate();
    void refreshDevices();
  } catch (e) {
    const msg = errorText(e);
    patchRemote({ error: msg });
    toast.show({ text: `Remote control couldn't start: ${msg}`, tone: "danger" });
  } finally {
    patchRemote({ busy: false });
  }
}

async function stopServer(): Promise<void> {
  patchRemote({ busy: true });
  running = false;
  stopDiff();
  releaseLock();
  try {
    if (isTauri()) await remoteStop();
    const st = isTauri() ? await remoteStatus() : null;
    patchRemote({ status: st, error: null, pairRequest: null, reconnects: [] });
  } catch (e) {
    patchRemote({ error: errorText(e) });
  } finally {
    patchRemote({ busy: false });
  }
}

/** Applies a settings change (called by the entry module's settings watcher). */
export function applySettings(prevR: RemoteSettings | null, next: RemoteSettings): Promise<void> {
  return serial(async () => {
    const isOn = running || !!remoteStore.get().status?.running;
    if (!next.enabled) {
      if (isOn) await stopServer();
      return;
    }
    if (!isOn) {
      await startServer();
      return;
    }
    if (prevR && !sameConfig(prevR, next)) {
      try {
        const st = await remoteUpdateConfig(toConfig(next));
        patchRemote({ status: st, error: st.error ?? null });
      } catch (e) {
        patchRemote({ error: errorText(e) });
        toast.show({ text: `Remote control settings couldn't be applied: ${errorText(e)}`, tone: "danger" });
      }
    }
  });
}

/** Retry after a failed start. */
export function restart(): Promise<void> {
  return serial(async () => {
    if (!settingsStore.get().remote.enabled) return;
    if (running) await stopServer();
    await startServer();
  });
}

/** Turns remote control on (persisted) and waits until the server runs. */
export async function ensureRunning(): Promise<boolean> {
  if (!settingsStore.get().remote.enabled) updateSettings((s: Settings) => ({ ...s, remote: { ...s.remote, enabled: true } }));
  await serial(async () => {
    if (!running) await startServer();
  });
  return running;
}

/* ───────────────────────── actions for the UI */

export async function refreshDevices(): Promise<void> {
  if (!isTauri()) return;
  try {
    patchRemote({ devices: (await remoteDevices()) as RemoteDeviceInfo[] });
  } catch {
    /* keep the old list */
  }
}

export async function refreshAudit(): Promise<void> {
  if (!isTauri()) return;
  try {
    patchRemote({ audit: await remoteAudit(200) });
  } catch {
    /* keep */
  }
}

export async function refreshInterfaces(): Promise<NetIface[]> {
  if (!isTauri()) return [];
  const list = await remoteInterfaces().catch(() => [] as NetIface[]);
  patchRemote({ interfaces: list });
  return list;
}

export async function refreshStatus(): Promise<void> {
  if (!isTauri()) return;
  const st = await remoteStatus().catch(() => null);
  if (st) patchRemote({ status: st });
}

export function setPairDialogOpen(open: boolean): void {
  patchRemote(open ? { pairDialogOpen: true, pairEvent: null, pairRequest: null } : { pairDialogOpen: false, pairRequest: null });
}

export function openPairing(urlBase: string, readOnly: boolean): Promise<Pairing> {
  return remoteOpenPairing(urlBase, readOnly, 600);
}

export function closePairing(): void {
  if (isTauri()) remoteClosePairing().catch(() => undefined);
}

export async function confirmDevice(pendingId: string, allow: boolean, readOnly: boolean): Promise<void> {
  await remoteConfirmDevice(pendingId, allow, readOnly);
  patchRemote({ pairRequest: null });
  void refreshDevices();
}

export async function answerReconnect(deviceId: string, allow: boolean): Promise<void> {
  try {
    await remoteConfirmReconnect(deviceId, allow);
  } finally {
    patchRemote((s) => ({ reconnects: s.reconnects.filter((r) => r.deviceId !== deviceId) }));
    void refreshDevices();
  }
}

export async function setDevice(deviceId: string, o: { name?: string; readOnly?: boolean; trustAnyIp?: boolean }): Promise<void> {
  await call<void>("remote_set_device", {
    deviceId,
    name: o.name ?? null,
    readOnly: o.readOnly ?? null,
    trustAnyIp: o.trustAnyIp ?? null,
  });
  await refreshDevices();
}

export async function revokeDevice(deviceId: string): Promise<void> {
  await remoteRevoke(deviceId);
  await refreshDevices();
}

export async function revokeAll(): Promise<void> {
  await remoteRevokeAll();
  await refreshDevices();
}

/** Test/diagnostic view of the bridge. */
export function bridgeDiagnostics(): { running: boolean; subs: string[]; queued: number } {
  return { running, subs: [...subs], queued: queue.length };
}
