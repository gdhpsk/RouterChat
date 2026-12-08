// Message search worker: opens the same IndexedDB, streams hits back in batches, cancellable per query.
import type { SearchHit } from "../core/types";
import { scanMessages, type ScanRequest } from "./scan";

export type WorkerIn = { type: "search"; id: number; req: ScanRequest } | { type: "cancel"; id: number };
export type WorkerOut = { type: "hits"; id: number; hits: SearchHit[] } | { type: "done"; id: number; count: number } | { type: "error"; id: number; message: string };

const ctx = globalThis as unknown as { postMessage(m: WorkerOut): void; onmessage: ((e: MessageEvent<WorkerIn>) => void) | null };
const cancelled = new Set<number>();
let latest = 0;

ctx.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === "cancel") {
    cancelled.add(msg.id);
    return;
  }
  latest = msg.id;
  const id = msg.id;
  // a newer query supersedes older ones
  const isCancelled = () => cancelled.has(id) || id !== latest;
  scanMessages(msg.req, (hits) => ctx.postMessage({ type: "hits", id, hits }), isCancelled)
    .then((count) => ctx.postMessage({ type: "done", id, count }))
    .catch((err: unknown) => ctx.postMessage({ type: "error", id, message: (err as Error)?.message ?? String(err) }))
    .finally(() => cancelled.delete(id));
};
