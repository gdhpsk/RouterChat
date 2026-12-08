// PersistQueue (performance.md §2.4): dirty rows batched into ONE readwrite transaction per flush,
// scheduled with requestIdleCallback (timeout 1 s); flush() is the urgent path (hidden, quit, export, migration).
import { convRange, openDB, txDone, type StoreName } from "./db";

type Op = { kind: "put"; value: unknown } | { kind: "del" };

/** A range delete over an index keyed by conversation (messages: [convId, seq] with an optional exclusive seq cutoff). */
interface RangeDelete {
  store: "messages" | "artifacts";
  convId: string;
  toSeq?: number;
}

/** Bookkeeping of persisted pending messages (meta key "pending"), so bootstrap can mark them interrupted without a full scan. */
export interface PendingRecord {
  key: "pending";
  ids: Record<string, string>;
}

type Scheduler = (fn: () => void) => void;

const defaultScheduler: Scheduler = (fn) => {
  const ric = (globalThis as { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number }).requestIdleCallback;
  if (typeof ric === "function") ric(fn, { timeout: 1000 });
  else setTimeout(fn, 16);
};

export class PersistQueue {
  private ops = new Map<StoreName, Map<string, Op>>();
  private ranges: RangeDelete[] = [];
  private scheduled = false;
  private running: Promise<void> | null = null;
  private again = false;
  /** msgIds of persisted messages that are pending → convId (mirror of meta "pending"). */
  private pendingIds = new Map<string, string>();
  private pendingDirty = false;
  private failures = 0;
  flushCount = 0;
  onError: (e: unknown) => void = (e) => console.error("RouterChat: saving failed", e);

  constructor(private scheduler: Scheduler = defaultScheduler) {}

  /** Seed the pending mirror from meta "pending" at bootstrap. */
  setPendingMirror(ids: Record<string, string>): void {
    this.pendingIds = new Map(Object.entries(ids));
  }

  get size(): number {
    let n = this.ranges.length;
    for (const m of this.ops.values()) n += m.size;
    return n;
  }

  private map(store: StoreName): Map<string, Op> {
    let m = this.ops.get(store);
    if (!m) this.ops.set(store, (m = new Map()));
    return m;
  }

  put(store: StoreName, key: string, value: unknown): void {
    this.map(store).set(key, { kind: "put", value });
    this.schedule();
  }

  del(store: StoreName, key: string): void {
    this.map(store).set(key, { kind: "del" });
    this.schedule();
  }

  /** Pending (unflushed) op for a key: the value, `null` for a pending delete, `undefined` when nothing is queued. */
  peek<T>(store: StoreName, key: string): T | null | undefined {
    const op = this.ops.get(store)?.get(key);
    if (!op) return undefined;
    return op.kind === "put" ? (op.value as T) : null;
  }

  /** Forget a queued op (kvSet writes directly and must not be overwritten by a stale queued value). */
  drop(store: StoreName, key: string): void {
    this.ops.get(store)?.delete(key);
  }

  /** Delete every row of a conversation in `store` (messages: optionally only seq < toSeq). */
  deleteRange(store: "messages" | "artifacts", convId: string, toSeq?: number): void {
    this.ranges.push({ store, convId, toSeq });
    this.schedule();
  }

  /** Cancel queued range deletes for a conversation (undo before the flush). Returns how many were removed. */
  cancelRanges(convId: string): number {
    const before = this.ranges.length;
    this.ranges = this.ranges.filter((r) => r.convId !== convId);
    return before - this.ranges.length;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    this.scheduler(() => {
      this.scheduled = false;
      void this.flush().catch(() => {});
    });
  }

  /** Writes everything queued so far in one transaction. Resolves when it is durable. */
  flush(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running.then(() => (this.size ? this.flush() : undefined));
    }
    if (!this.size) return Promise.resolve();
    const ops = this.ops;
    const ranges = this.ranges;
    this.ops = new Map();
    this.ranges = [];
    const run = this.write(ops, ranges)
      .then(() => {
        this.failures = 0;
        this.flushCount++;
      })
      .catch((e) => {
        this.failures++;
        // re-queue what failed unless newer ops for the same keys arrived meanwhile; give up after 3 tries
        if (this.failures <= 3) {
          for (const [store, m] of ops) {
            const cur = this.map(store);
            for (const [k, op] of m) if (!cur.has(k)) cur.set(k, op);
          }
          this.ranges = [...ranges, ...this.ranges];
        }
        this.onError(e);
        throw e;
      })
      .finally(() => {
        this.running = null;
        if (this.again) {
          this.again = false;
          if (this.size) this.schedule();
        }
      });
    this.running = run;
    return run;
  }

  private trackPending(ops: Map<StoreName, Map<string, Op>>, ranges: RangeDelete[]): void {
    const msgs = ops.get("messages");
    if (msgs) {
      for (const [id, op] of msgs) {
        const v = op.kind === "put" ? (op.value as { pending?: boolean; convId?: string }) : null;
        if (v && v.pending) {
          if (!this.pendingIds.has(id)) {
            this.pendingIds.set(id, v.convId ?? "");
            this.pendingDirty = true;
          }
        } else if (this.pendingIds.delete(id)) this.pendingDirty = true;
      }
    }
    for (const r of ranges) {
      if (r.store !== "messages" || r.toSeq !== undefined) continue;
      for (const [id, conv] of this.pendingIds) {
        if (conv === r.convId) {
          this.pendingIds.delete(id);
          this.pendingDirty = true;
        }
      }
    }
  }

  private async write(ops: Map<StoreName, Map<string, Op>>, ranges: RangeDelete[]): Promise<void> {
    this.trackPending(ops, ranges);
    const stores = new Set<StoreName>(ops.keys());
    for (const r of ranges) stores.add(r.store);
    const writePending = this.pendingDirty;
    if (writePending) stores.add("meta");
    if (!stores.size) return;
    const db = await openDB();
    const tx = db.transaction([...stores], "readwrite");
    const done = txDone(tx);
    // 1. range deletes (clear / delete conversation), 2. deletes, 3. puts (so an undo re-put in the same batch wins)
    for (const r of ranges) {
      const idx = tx.objectStore(r.store).index("byConv");
      const range = r.store === "messages" ? convRange(r.convId, r.toSeq) : IDBKeyRange.only(r.convId);
      const cur = idx.openKeyCursor(range);
      const os = tx.objectStore(r.store);
      const putBack = ops.get(r.store);
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        const pk = String(c.primaryKey);
        // rows re-put in this batch are written after; skip deleting them to keep the request count low
        if (!putBack?.has(pk)) os.delete(c.primaryKey);
        c.continue();
      };
    }
    for (const [store, m] of ops) {
      const os = tx.objectStore(store);
      for (const [k, op] of m) if (op.kind === "del") os.delete(k);
    }
    for (const [store, m] of ops) {
      const os = tx.objectStore(store);
      for (const [, op] of m) if (op.kind === "put") os.put(op.value);
    }
    if (writePending) {
      const rec: PendingRecord = { key: "pending", ids: Object.fromEntries(this.pendingIds) };
      tx.objectStore("meta").put(rec);
    }
    await done;
    if (writePending) this.pendingDirty = false;
  }
}

/** The app-wide queue (state actions and library actions enqueue here). */
export const persistQueue = new PersistQueue();
