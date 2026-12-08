// P08 engine: createEngine(deps): EngineApi (§3.4, §4.3). The only code that calls models or tools; UI, remote, quick ask
// and slash commands use EngineApi. P99 bootstrap: setEngine(createEngine({ providers })).
import type { Attachment, ModelRef } from "../core/types";
import {
  EngineError, type EngineApi, type EngineDeps, type EngineEvent, type PreviewRequest, type SendInput, type SendResult,
} from "../core/engine";
import { call as tauriCall } from "../core/tauri";
import { uid } from "../core/format";
import {
  appendMessage, ensureMessages, getMessage, getPath, ingestAttachmentData, kvSet, patchMessage, registerBeforeQuit, setLeaf, setRun, updateConversation,
} from "../state/actions";
import { runStore } from "../state/stores";
import { Budget, budgetText } from "./budget";
import { McpManager } from "./tools/mcp";
import { ComputerWindow, tauriWindowControl, type WindowControl } from "./tools/computer";
import { decide as decideApproval, cancelApprovals } from "./approvals";
import { answerQuestion as answerPendingQuestion, cancelQuestions } from "./questions";
import { runCompare } from "./compare";
import { startTurn } from "./turn";
import { enqueue, cancelQueued, drainQueue } from "./queue";
import { buildRequest } from "./request";
import { registerEngineSlash, runSlash } from "./slash";
import { askQuick } from "./quick";
import { maybeTitle } from "./titles";
import { mentionAttachments } from "./mentions";
import { touchRecentModel } from "./usage";
import { getConv, settings, type CallFn, type Runtime } from "./runtime";

export interface EngineHandle extends EngineApi {
  /** unregisters commands, hooks and the MCP manager (tests, hot reload) */
  dispose(): void;
  /** resolves when the conversation has no active run (tests, quick ask) */
  waitIdle(convId: string): Promise<void>;
}

export interface EngineOptions {
  /** window control for computer use (defaults to the Tauri window API) */
  window?: WindowControl;
  /** load user slash commands from command folders (S; default true) */
  userCommands?: boolean;
}

export function createEngine(deps: EngineDeps, options: EngineOptions = {}): EngineHandle {
  const call: CallFn = deps.call ?? tauriCall;
  const listeners = new Set<(e: EngineEvent) => void>();
  const rt = {
    call,
    providers: deps.providers,
    now: deps.now ?? Date.now,
    emit(e: EngineEvent) {
      for (const l of [...listeners]) {
        try {
          l(e);
        } catch (err) {
          console.error("RouterChat: engine listener failed", err);
        }
      }
    },
    runs: new Map(),
    pending: new Map(),
    pendingQuestions: new Map(),
    skipConnectors: new Set(),
    connectorWaiters: new Map(),
    instructions: new Map(),
    hooks: new Map(),
    globalHooks: null,
    env: { value: null, loaded: false },
    disposed: false,
  } as unknown as Runtime;
  rt.budget = new Budget(rt);
  rt.mcp = new McpManager(call);
  rt.win = new ComputerWindow(options.window ?? tauriWindowControl);

  /* ───────────── helpers */

  const requireConv = (convId: string) => {
    const c = getConv(convId);
    if (!c) throw new EngineError("not_found", "Conversation not found");
    return c;
  };

  const busy = () => new EngineError("busy", "This conversation is still working. Wait for it to finish, queue your message, or stop it first.");

  async function folderExists(path: string): Promise<boolean> {
    try {
      const r = await call<boolean[]>("paths_exist", { paths: [path] });
      return !Array.isArray(r) || r[0] !== false;
    } catch {
      return true; // unknown: try
    }
  }

  /** Checks shared by every call that will generate: model, key, folder, budget. */
  async function preflight(convId: string, model?: ModelRef): Promise<ModelRef> {
    const conv = requireConv(convId);
    const ref = model || conv.model;
    if (!ref) throw new EngineError("no_model", "Choose a model first.");
    let providerId: string;
    try {
      providerId = rt.providers.parseModelRef(ref).providerId;
    } catch {
      throw new EngineError("no_model", `"${ref}" isn't a valid model.`);
    }
    if (rt.providers.providerHasKey(providerId) === false) throw new EngineError("no_key", `Add an API key for ${providerLabel(providerId)} to use ${ref}.`);
    if (conv.mode === "workspace") {
      if (!conv.workspace) throw new EngineError("unavailable", "Open a folder first.");
      if (!(await folderExists(conv.workspace))) throw new EngineError("unavailable", "Folder not found");
    }
    const b = await rt.budget.check();
    if (b?.over && b.action === "block") {
      const text = `${budgetText(b)}. Raise the budget in Settings ▸ Usage to continue.`;
      if (!rt.runs.has(convId)) setRun(convId, { convId, status: "paused", turnId: uid(), startedAt: rt.now(), step: 0, maxSteps: 0, pausedReason: "budget", error: text });
      throw new EngineError("budget", text);
    }
    return ref;
  }

  function providerLabel(providerId: string): string {
    return settings().providers.find((p) => p.id === providerId)?.label ?? providerId;
  }

  /** Clears a paused/budget RunState left from an earlier turn (not an active run). */
  function clearPaused(convId: string): void {
    if (!rt.runs.has(convId) && runStore.get().runs[convId]) setRun(convId, null);
  }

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
          /* keep it inline: the request can still use the data URL */
        }
      }
      out.push(a);
    }
    return out;
  }

  /* ───────────── API */

  const api: EngineHandle = {
    async send(convId: string, input: SendInput, opts?: { whenBusy?: "reject" | "queue" | "interrupt" }): Promise<SendResult> {
      const conv = requireConv(convId);
      const role = input.role ?? "user";
      const generating = role === "user" || role === "tool";
      const whenBusy = opts?.whenBusy ?? "reject";
      if (rt.runs.has(convId)) {
        // only plain user messages can wait in the queue (QueuedInput has no role)
        if (whenBusy === "reject" || role !== "user") throw busy();
        if (whenBusy === "queue") return { queued: true, queuedId: enqueue(rt, convId, input).id };
        const run = rt.runs.get(convId);
        api.stop(convId);
        await run?.done;
      }
      if (role === "user" && !input.text.trim() && !input.attachments?.length) throw new EngineError("invalid", "Nothing to send.");
      let ref: ModelRef | undefined;
      if (generating) ref = await preflight(convId, input.model);
      await ensureMessages(convId);
      const memoryOnly = !!conv.incognito;
      let atts = await ingestAttachments(input.attachments ?? [], memoryOnly);
      const cur = getConv(convId) ?? conv;
      if (role === "user" && cur.mode === "workspace" && cur.workspace && settings().attachMentions) {
        try {
          atts = [...atts, ...(await ingestAttachments(await mentionAttachments(call, cur.workspace, input.text, atts), memoryOnly))];
        } catch {
          /* mentions are best effort */
        }
      }
      // a run may have started while we were awaiting
      if (rt.runs.has(convId)) {
        if (whenBusy === "queue" && role === "user") return { queued: true, queuedId: enqueue(rt, convId, { ...input, attachments: atts }).id };
        throw busy();
      }
      clearPaused(convId);
      let toolName: string | undefined;
      if (role === "tool" && input.toolCallId) {
        for (const m of getPath(convId)) for (const tc of m.toolCalls ?? []) if (tc.id === input.toolCallId) toolName = tc.function.name;
      }
      const msg = appendMessage(convId, {
        id: uid(),
        role,
        content: input.text,
        createdAt: rt.now(),
        ...(atts.length ? { attachments: atts } : {}),
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        ...(toolName ? { toolName, toolStatus: "ok" as const } : {}),
        ...(input.via ? { via: input.via } : {}),
      });
      rt.emit({ type: "message:new", convId, msgId: msg.id, role });
      if (role === "user") maybeTitle(rt, convId, input.text);
      if (generating && ref) {
        touchRecentModel(ref);
        startTurn(rt, convId, input.model ? { model: input.model } : {});
      }
      return { messageId: msg.id };
    },

    cancelQueued(convId: string, queuedId: string): void {
      cancelQueued(rt, convId, queuedId);
    },

    async continue(convId: string): Promise<void> {
      if (rt.runs.has(convId)) throw busy();
      await preflight(convId);
      await ensureMessages(convId);
      if (rt.runs.has(convId)) throw busy();
      clearPaused(convId);
      startTurn(rt, convId);
    },

    async regenerate(convId: string, messageId: string, opts?: { model?: ModelRef }): Promise<void> {
      if (rt.runs.has(convId)) throw busy();
      await preflight(convId, opts?.model);
      await ensureMessages(convId);
      const m = getMessage(convId, messageId);
      if (!m) throw new EngineError("not_found", "That message no longer exists.");
      if (rt.runs.has(convId)) throw busy();
      clearPaused(convId);
      setLeaf(convId, m.role === "user" ? m.id : m.parentId);
      if (opts?.model) touchRecentModel(opts.model);
      startTurn(rt, convId, opts?.model ? { model: opts.model } : {});
    },

    async editMessage(convId: string, messageId: string, text: string, resend: boolean): Promise<void> {
      requireConv(convId);
      await ensureMessages(convId);
      const m = getMessage(convId, messageId);
      if (!m) throw new EngineError("not_found", "That message no longer exists.");
      if (!resend || m.role !== "user") {
        patchMessage(convId, messageId, { content: text }, { persist: "now" });
        return;
      }
      if (rt.runs.has(convId)) throw busy();
      await preflight(convId);
      if (rt.runs.has(convId)) throw busy();
      clearPaused(convId);
      const sib = appendMessage(convId, {
        id: uid(),
        role: "user",
        content: text,
        createdAt: rt.now(),
        parentId: m.parentId,
        ...(m.attachments?.length ? { attachments: m.attachments } : {}),
        ...(m.via ? { via: m.via } : {}),
      });
      rt.emit({ type: "message:new", convId, msgId: sib.id, role: "user" });
      startTurn(rt, convId);
    },

    stop(convId: string): void {
      const run = rt.runs.get(convId);
      if (run) {
        run.ctrl.abort();
        for (const id of run.commands) call("kill_command", { id }).catch(() => undefined);
      }
      cancelApprovals(rt, convId, "stop");
      cancelQuestions(rt, convId, "stop");
      rt.connectorWaiters.get(convId)?.();
      void rt.win.show(convId);
      if (!run) clearPaused(convId);
    },

    decide(callId, decision, by) {
      return decideApproval(rt, callId, decision, by ?? "desktop");
    },

    answerQuestion(callId, answers, by) {
      answerPendingQuestion(rt, callId, answers, by ?? "desktop");
    },

    compare(convId, input, models) {
      return runCompare(rt, convId, input, models);
    },

    killTool(convId: string, callId: string): void {
      const run = rt.runs.get(convId);
      run?.callCtrls?.get(callId)?.abort();
      call("kill_command", { id: callId }).catch(() => undefined);
    },

    // rarely used paths are lazy chunks (keeps the entry small, §0.1 rule 12)
    undoChange: async (convId, toolMsgId) => (await import("./changes")).undoChange(rt, convId, toolMsgId),
    undoTurn: async (convId, turnId) => (await import("./changes")).undoTurn(rt, convId, turnId),
    rewind: async (convId, messageId, what) => (await import("./changes")).rewind(rt, convId, messageId, what),
    compact: async (convId, focus) => {
      if (rt.runs.has(convId)) throw busy();
      return (await import("./compact")).compact(rt, convId, focus);
    },

    async approvePlan(convId: string, mode: "ask" | "auto-edit", comments?: string): Promise<void> {
      const conv = requireConv(convId);
      if (!conv.plan || conv.plan.status !== "pending") throw new EngineError("invalid", "There's no plan waiting for approval.");
      if (rt.runs.has(convId)) throw busy();
      const plan = conv.plan;
      updateConversation(convId, (c) => ({ ...c, agentMode: mode, plan: { ...plan, status: "approved" } }), { touch: false });
      try {
        await api.send(convId, { text: `Approved. Execute the plan.${comments?.trim() ? `\n\n${comments.trim()}` : ""}` });
      } catch (e) {
        updateConversation(convId, (c) => ({ ...c, agentMode: conv.agentMode, plan }), { touch: false });
        throw e;
      }
    },

    async revisePlan(convId: string, feedback: string): Promise<void> {
      const conv = requireConv(convId);
      if (rt.runs.has(convId)) throw busy();
      const plan = conv.plan;
      if (plan) updateConversation(convId, (c) => ({ ...c, agentMode: "plan", plan: { ...plan, status: "revised" } }), { touch: false });
      try {
        await api.send(convId, { text: feedback.trim() || "Please revise the plan." });
      } catch (e) {
        if (plan) updateConversation(convId, (c) => ({ ...c, plan }), { touch: false });
        throw e;
      }
    },

    async previewRequest(convId: string): Promise<PreviewRequest> {
      const conv = requireConv(convId);
      await ensureMessages(convId);
      const { request } = await buildRequest(rt, conv, getPath(convId).filter((m) => !m.pending));
      const wire = rt.providers.previewWire(request);
      let body: unknown = wire.debugBody;
      if (body === undefined || body === null) {
        try {
          body = wire.body ? JSON.parse(wire.body) : null;
        } catch {
          body = wire.body ?? null;
        }
      }
      return { url: wire.url, headers: { ...wire.headers }, body, dropped: request.dropped, providerId: request.providerId, dialect: request.dialect };
    },

    contextBreakdown: async (convId) => (await import("./context")).contextBreakdown(rt, convId),

    skipConnectorWait(convId: string): void {
      rt.skipConnectors.add(convId);
      rt.connectorWaiters.get(convId)?.();
    },

    runSlash: (convId, text, source) => runSlash(convId, text, source ?? "desktop"),

    ask: (text, opts) => askQuick(rt, text, opts ?? {}),

    mcp: {
      reconnect: (serverId) => rt.mcp.reconnect(serverId),
      logs: (serverId) => rt.mcp.logs(serverId),
    },

    isRunning: (convId) => rt.runs.has(convId),

    on(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async waitIdle(convId: string): Promise<void> {
      for (let i = 0; i < 1000; i++) {
        const run = rt.runs.get(convId);
        if (!run) return;
        await run.done;
        await Promise.resolve();
      }
    },

    dispose(): void {
      if (rt.disposed) return;
      rt.disposed = true;
      for (const id of [...rt.runs.keys()]) api.stop(id);
      for (const u of cleanups.splice(0)) {
        try {
          u();
        } catch {
          /* ignore */
        }
      }
      rt.mcp.dispose();
      listeners.clear();
    },
  };
  rt.api = api;

  /* ───────────── wiring */
  const cleanups: (() => void)[] = [];
  // queued follow-ups go out after a turn that ended ok
  listeners.add((e) => {
    if (e.type === "turn:end" && e.status === "ok") queueMicrotask(() => drainQueue(rt, e.convId));
  });
  cleanups.push(registerEngineSlash(rt));
  // record background commands still running at quit (§3.3 "Interrupted runs")
  cleanups.push(
    registerBeforeQuit(async () => {
      try {
        const list = await call<{ command: string; running: boolean; background: boolean }[]>("list_processes");
        const cmds = (Array.isArray(list) ? list : []).filter((p) => p.running && p.background).map((p) => p.command);
        if (cmds.length) await kvSet("interrupted", cmds);
      } catch {
        /* not in the desktop app */
      }
    }),
  );
  if (options.userCommands !== false) {
    let stopUserCommands: (() => void) | null = null;
    void import("./commands")
      .then((m) => {
        if (!rt.disposed) stopUserCommands = m.startUserCommands(rt);
      })
      .catch((e) => console.error("RouterChat: user commands unavailable", e));
    cleanups.push(() => stopUserCommands?.());
  }
  rt.mcp.start();
  return api;
}

export type { EngineApi, EngineDeps };
