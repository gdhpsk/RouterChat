// Follow-up queue per conversation (C17, whenBusy "queue"): stored in runStore.queued; after turn:end with status "ok" the
// next queued input is sent; on error/stopped/paused the queue is kept and shown (the user decides).
import type { QueuedInput } from "../core/types";
import { uid } from "../core/format";
import { dequeueInput, enqueueInput } from "../state/actions";
import { runStore } from "../state/stores";
import type { SendInput } from "../core/engine";
import { errText, type Runtime } from "./runtime";

export function enqueue(rt: Runtime, convId: string, input: SendInput): QueuedInput {
  const q: QueuedInput = { id: uid(), text: input.text, attachments: input.attachments ?? [], createdAt: rt.now() };
  if (input.via) q.via = input.via;
  enqueueInput(convId, q);
  rt.emit({ type: "queue:changed", convId });
  return q;
}

export function cancelQueued(rt: Runtime, convId: string, queuedId: string): void {
  if (dequeueInput(convId, queuedId)) rt.emit({ type: "queue:changed", convId });
}

export function hasQueued(convId: string): boolean {
  return !!runStore.get().queued[convId]?.length;
}

/** Dequeues all queued inputs for a conversation in FIFO order and emits `queue:changed` once if any were removed. */
export function dequeueAll(rt: Runtime, convId: string): QueuedInput[] {
  const out: QueuedInput[] = [];
  while (hasQueued(convId)) {
    const next = dequeueInput(convId);
    if (!next) break;
    out.push(next);
  }
  if (out.length) rt.emit({ type: "queue:changed", convId });
  return out;
}

/** Sends the next queued input (called after a turn ended "ok"). */
export function drainQueue(rt: Runtime, convId: string): void {
  if (rt.disposed || rt.runs.has(convId) || !hasQueued(convId)) return;
  const next = dequeueInput(convId);
  if (!next) return;
  rt.emit({ type: "queue:changed", convId });
  const input: SendInput = { text: next.text, attachments: next.attachments };
  if (next.via) input.via = next.via;
  rt.api.send(convId, input, { whenBusy: "queue" }).catch((e) => {
    // put it back so nothing typed is lost
    enqueueInput(convId, next);
    rt.emit({ type: "queue:changed", convId });
    rt.emit({ type: "notice", convId, level: "error", text: `Queued message not sent: ${errText(e)}` });
  });
}
