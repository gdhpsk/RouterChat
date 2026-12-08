// Message actions shared by rows and commands (engine calls with user-facing error handling).
import type { ChatMessage, ModelRef } from "../../core/types";
import { engine, EngineError } from "../../core/engine";
import { copyText } from "../../core/format";
import { errorText } from "../../core/tauri";
import { branchToNew, deleteMessage, getDebug, setActive } from "../../state/actions";
import { createStore } from "../../state/createStore";
import { convStore } from "../../state/stores";
import { confirm, openOverlay, pickModel } from "../../state/ui";
import { toast } from "../../ui";

export function reportError(e: unknown, what: string): void {
  if (e instanceof EngineError && e.code === "busy") {
    toast.show({ text: "Wait for the current reply to finish, or stop it first.", tone: "warn" });
    return;
  }
  toast.show({ text: `${what}: ${errorText(e)}`, tone: "danger" });
}

async function guard(what: string, fn: () => Promise<unknown> | unknown): Promise<void> {
  try {
    await fn();
  } catch (e) {
    reportError(e, what);
  }
}

export const regenerate = (convId: string, msgId: string, model?: ModelRef) =>
  guard("Couldn't regenerate", () => engine().regenerate(convId, msgId, model ? { model } : undefined));

export const continueRun = (convId: string) => guard("Couldn't continue", () => engine().continue(convId));

export const stopRun = (convId: string) => guard("Couldn't stop", () => engine().stop(convId));

export async function switchModelAndRetry(convId: string, msgId: string): Promise<void> {
  const current = convStore.get().byId[convId]?.model;
  const ref = await pickModel("conversation", { convId, ...(current ? { current } : {}) });
  if (ref) await regenerate(convId, msgId, ref);
}

export const compactAndRetry = (convId: string, msgId: string) =>
  guard("Couldn't compact", async () => {
    await engine().compact(convId);
    await engine().regenerate(convId, msgId);
  });

export const editMessage = (convId: string, msgId: string, text: string, resend: boolean) =>
  guard(resend ? "Couldn't resend" : "Couldn't save", () => engine().editMessage(convId, msgId, text, resend));

export function copyMessage(m: ChatMessage): void {
  void copyText(m.content).then(
    () => toast.show({ text: "Copied", tone: "ok", durationMs: 1500 }),
    (e: unknown) => reportError(e, "Couldn't copy"),
  );
}

export function deleteWithUndo(convId: string, msgId: string): void {
  try {
    const { undo } = deleteMessage(convId, msgId);
    toast.show({ text: "Message deleted", action: { label: "Undo", run: undo }, durationMs: 6000 });
  } catch (e) {
    reportError(e, "Couldn't delete");
  }
}

export function branch(convId: string, msgId: string): void {
  try {
    const c = branchToNew(convId, msgId);
    void setActive(c.id);
  } catch (e) {
    reportError(e, "Couldn't branch");
  }
}

export async function rewind(convId: string, msgId: string, what: "code" | "chat" | "both"): Promise<void> {
  if (what !== "chat") {
    const ok = await confirm({
      title: what === "both" ? "Rewind code and conversation?" : "Restore code?",
      message:
        what === "both"
          ? "Undoes every file change made from this message on, and moves the conversation back to before it. Later messages stay available as a branch."
          : "Undoes every file change made from this message on, newest first.",
      confirmLabel: "Rewind",
      danger: true,
    });
    if (!ok) return;
  }
  await guard("Couldn't rewind", async () => {
    const r = await engine().rewind(convId, msgId, what);
    if (r.failed.length) {
      toast.show({
        text: `Rewound ${r.reverted} change${r.reverted === 1 ? "" : "s"}; ${r.failed.length} failed`,
        tone: "warn",
        action: { label: "Show details", run: () => openOverlay({ kind: "json", title: "Rewind failures", data: r.failed }) },
        durationMs: 8000,
      });
    } else if (what !== "chat") toast.show({ text: `Rewound ${r.reverted} change${r.reverted === 1 ? "" : "s"}`, tone: "ok" });
  });
}

export async function undoTurn(convId: string, turnId: string, files: number): Promise<void> {
  const ok = await confirm({
    title: "Undo this turn's changes?",
    message: `Reverts ${files} file${files === 1 ? "" : "s"} changed in this turn, newest change first.`,
    confirmLabel: "Undo turn",
    danger: true,
  });
  if (!ok) return;
  await guard("Couldn't undo", async () => {
    const r = await engine().undoTurn(convId, turnId);
    if (r.failed.length)
      toast.show({
        text: `Undid ${r.reverted}; ${r.failed.length} failed`,
        tone: "warn",
        action: { label: "Show details", run: () => openOverlay({ kind: "json", title: "Undo failures", data: r.failed }) },
        durationMs: 8000,
      });
    else toast.show({ text: `Undid ${r.reverted} change${r.reverted === 1 ? "" : "s"}`, tone: "ok" });
  });
}

export async function showRaw(msgId: string): Promise<void> {
  try {
    const d = await getDebug(msgId);
    if (!d) {
      toast.show({ text: "No request record was kept for this message.", tone: "neutral" });
      return;
    }
    const data = d.full ? { request: d.request, response: d.response } : { note: "Large exchange: only a summary was kept.", request: d.request, response: d.response };
    openOverlay({ kind: "json", title: "Raw request / response", data });
  } catch (e) {
    reportError(e, "Couldn't load the raw exchange");
  }
}

/** Read aloud (C12) with Web Speech API: reactive speaking msgId + speech rate controls. */
export const SPEECH_RATES = [0.85, 1, 1.25, 1.5, 2] as const;
export type SpeechRate = (typeof SPEECH_RATES)[number];

export interface ReadAloudState {
  msgId: string | null;
  rate: SpeechRate;
}

export const readAloudStore = createStore<ReadAloudState>({ msgId: null, rate: 1 });

export function getReadAloudState(): ReadAloudState {
  return readAloudStore.get();
}

export function subscribeReadAloud(fn: () => void): () => void {
  return readAloudStore.subscribe(fn);
}

let speakingText: string | null = null;
let speakingSeq = 0;

function getSpeechApi(): { synth: SpeechSynthesis; Utterance: typeof SpeechSynthesisUtterance } | null {
  const g = globalThis as {
    window?: { speechSynthesis?: SpeechSynthesis; SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance };
    speechSynthesis?: SpeechSynthesis;
    SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance;
  };
  const synth = g.window?.speechSynthesis ?? g.speechSynthesis;
  const Utterance = g.window?.SpeechSynthesisUtterance ?? g.SpeechSynthesisUtterance;
  if (!synth || !Utterance) return null;
  return { synth, Utterance };
}

function stripForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " code block ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_#>|]/g, "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
}

function startUtterance(msgId: string, text: string, rate: SpeechRate): boolean {
  const api = getSpeechApi();
  if (!api) {
    toast.show({ text: "Read aloud isn't available on this system.", tone: "warn" });
    return false;
  }
  const seq = ++speakingSeq;
  api.synth.cancel();
  const u = new api.Utterance(stripForSpeech(text));
  u.rate = rate;
  const finish = () => {
    if (speakingSeq !== seq) return;
    speakingText = null;
    readAloudStore.set((s) => (s.msgId === msgId ? { ...s, msgId: null } : s));
  };
  u.onend = finish;
  u.onerror = finish;
  speakingText = text;
  readAloudStore.set({ msgId, rate });
  api.synth.speak(u);
  return true;
}

export function stopReadAloud(): void {
  speakingSeq++;
  speakingText = null;
  getSpeechApi()?.synth.cancel();
  readAloudStore.set((s) => (s.msgId === null ? s : { ...s, msgId: null }));
}

export function setSpeechRate(rate: SpeechRate): void {
  const cur = readAloudStore.get();
  if (cur.msgId && speakingText !== null) {
    startUtterance(cur.msgId, speakingText, rate);
    return;
  }
  readAloudStore.set((s) => (s.rate === rate ? s : { ...s, rate }));
}

export function cycleSpeechRate(): SpeechRate {
  const cur = readAloudStore.get().rate;
  const idx = SPEECH_RATES.indexOf(cur);
  const next = SPEECH_RATES[(idx + 1) % SPEECH_RATES.length];
  setSpeechRate(next);
  return next;
}

export function readAloud(msgId: string, text: string): void {
  const api = getSpeechApi();
  if (!api) {
    toast.show({ text: "Read aloud isn't available on this system.", tone: "warn" });
    return;
  }
  const cur = readAloudStore.get();
  if (cur.msgId === msgId && api.synth.speaking) {
    stopReadAloud();
    return;
  }
  startUtterance(msgId, text, cur.rate);
}
