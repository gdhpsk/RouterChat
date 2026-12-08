/**
 * Main-window side of quick ask (SPEC §2.16, §3.9). The quick window sends `quick:ask`; this bridge creates a
 * non-activated Chat conversation through `engine().ask`, pins its messages, and streams the answer back as
 * `quick:delta` (full text so far, at most once per streamStore flush — works while the main window is hidden)
 * and `quick:done`. Pure of Tauri: dependencies are injected so it is unit-tested.
 */
import type { EngineEvent } from "../core/engine";
import type { ModelRef } from "../core/types";
import {
  QUICK_DELTA,
  QUICK_DONE,
  QUICK_STATE,
  type QuickAskPayload,
  type QuickDonePayload,
  type QuickOpenPayload,
  type QuickStatePayload,
  type QuickStopPayload,
} from "../quick/protocol";
import { AnswerText } from "./policy";

/** Minimum spacing of `quick:delta` events (the final text is always sent on message:done / turn:end). */
export const QUICK_DELTA_MIN_MS = 33;

export interface QuickBridgeDeps {
  ask(text: string, model?: ModelRef): Promise<{ convId: string; messageId: string }>;
  /** Follow-up in an existing quick-ask conversation via engine().send. */
  send?(convId: string, text: string, model?: ModelRef): Promise<unknown>;
  /** Stop an in-flight quick-ask run via engine().stop. */
  stop?(convId: string): void;
  onEngine(fn: (e: EngineEvent) => void): () => void;
  /** streamStore.onFlush */
  onFlush(fn: () => void): () => void;
  /** emitTo("quick", event, payload) */
  emit(event: string, payload: unknown): void;
  pin(convId: string, pinned: boolean): void;
  /** setActive(convId) + show the main window + hide the quick window */
  openInApp(convId: string): Promise<void>;
  state(): QuickStatePayload;
  now(): number;
  log?: (msg: string, e: unknown) => void;
}

interface Early {
  text: AnswerText;
  done?: QuickDonePayload;
}

export interface QuickBridge {
  handleAsk(p: QuickAskPayload): Promise<void>;
  handleStop(p?: QuickStopPayload): void;
  handleOpen(p: QuickOpenPayload): Promise<void>;
  handleHello(): void;
  /** re-send quick:state (default model / favorites changed) */
  pushState(): void;
  currentConvId(): string | null;
  dispose(): void;
}

function errorMessage(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return "Something went wrong";
}

export function createQuickBridge(deps: QuickBridgeDeps): QuickBridge {
  let token = 0;
  let convId: string | null = null;
  let pending = false;
  let text = new AnswerText();
  let dirty = false;
  let done: QuickDonePayload | null = null;
  let lastEmit = -Infinity;
  /** deltas of conversations seen while an ask is pending (the conversation id isn't known yet) */
  const early = new Map<string, Early>();

  const emitDelta = (force: boolean): void => {
    if (!convId || !dirty) return;
    const now = deps.now();
    if (!force && now - lastEmit < QUICK_DELTA_MIN_MS) return;
    dirty = false;
    lastEmit = now;
    deps.emit(QUICK_DELTA, { convId, content: text.text });
  };

  const emitDone = (p: QuickDonePayload): void => {
    done = p;
    deps.emit(QUICK_DONE, p);
  };

  const offEngine = deps.onEngine((e) => {
    if (e.type === "delta") {
      const chunk = e.delta.content;
      if (!chunk) return;
      if (e.convId === convId) {
        text.append(e.msgId, chunk);
        dirty = true;
      } else if (pending) {
        let x = early.get(e.convId);
        if (!x) early.set(e.convId, (x = { text: new AnswerText() }));
        x.text.append(e.msgId, chunk);
      }
    } else if (e.type === "message:done") {
      if (e.convId === convId) emitDelta(true);
    } else if (e.type === "turn:end") {
      const p: QuickDonePayload = { convId: e.convId };
      if (e.status === "error") p.error = e.error || "The request failed.";
      if (e.convId === convId) {
        emitDelta(true);
        emitDone(p);
      } else if (pending) {
        const x = early.get(e.convId) ?? { text: new AnswerText() };
        x.done = p;
        early.set(e.convId, x);
      }
    }
  });

  const offFlush = deps.onFlush(() => emitDelta(false));

  return {
    async handleAsk(p) {
      const q = (p.text ?? "").trim();
      if (!q) return;
      const mine = ++token;
      const targetConvId = typeof p.convId === "string" && p.convId ? p.convId : null;
      if (targetConvId && deps.send) {
        if (convId && convId !== targetConvId) deps.pin(convId, false);
        if (convId !== targetConvId) deps.pin(targetConvId, true);
        convId = targetConvId;
        pending = false;
        text = new AnswerText();
        dirty = false;
        done = null;
        lastEmit = -Infinity;
        early.clear();
        try {
          await deps.send(targetConvId, q, p.model || undefined);
        } catch (e) {
          if (mine !== token) return;
          deps.log?.("quick follow-up failed", e);
          emitDone({ convId: targetConvId, error: errorMessage(e) });
        }
        return;
      }
      if (convId) deps.pin(convId, false);
      convId = null;
      pending = true;
      text = new AnswerText();
      dirty = false;
      done = null;
      lastEmit = -Infinity;
      early.clear();
      try {
        const r = await deps.ask(q, p.model || undefined);
        if (mine !== token) return; // superseded by a newer ask
        convId = r.convId;
        pending = false;
        deps.pin(r.convId, true);
        const x = early.get(r.convId);
        early.clear();
        if (x) {
          text = x.text;
          dirty = !x.text.empty;
          emitDelta(true);
          if (x.done) emitDone(x.done);
        }
      } catch (e) {
        if (mine !== token) return;
        pending = false;
        early.clear();
        deps.log?.("quick ask failed", e);
        emitDone({ convId: "", error: errorMessage(e) });
      }
    },
    handleStop(p) {
      const target = (typeof p?.convId === "string" && p.convId) || convId;
      if (target) deps.stop?.(target);
    },
    async handleOpen(p) {
      if (!p.convId) return;
      try {
        await deps.openInApp(p.convId);
      } finally {
        deps.pin(p.convId, false);
      }
    },
    handleHello() {
      deps.emit(QUICK_STATE, deps.state());
      if (convId && !text.empty) {
        dirty = true;
        emitDelta(true);
      }
      if (convId && done) deps.emit(QUICK_DONE, done);
    },
    pushState() {
      deps.emit(QUICK_STATE, deps.state());
    },
    currentConvId: () => convId,
    dispose() {
      offEngine();
      offFlush();
      if (convId) deps.pin(convId, false);
      early.clear();
    },
  };
}
