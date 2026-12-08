// Search (§3.3): instant title/preview search over metas, message search in a worker, knowledge retrieval.
import type { ConvMode, Conversation, KnowledgeChunk, Role, SearchHit } from "../core/types";
import { persistQueue } from "../storage/persistQueue";
import { repo } from "../storage/repo";
import { onKnowledgeChanged } from "../state/library";
import { convStore } from "../state/stores";
import { estimateTokens, selectKnowledge } from "./knowledge";
import { findMatch, makeMatcher } from "./match";
import { scanMessages } from "./scan";
import type { WorkerIn, WorkerOut } from "./search.worker";

export { estimateTokens };

/** Splits "tag:foo bar baz" into tags and free text. */
export function parseSearchQuery(query: string): { tags: string[]; text: string } {
  const tags: string[] = [];
  const rest: string[] = [];
  for (const part of query.trim().split(/\s+/)) {
    if (!part) continue;
    const m = /^tag:(.+)$/i.exec(part);
    if (m) tags.push(m[1].toLowerCase());
    else rest.push(part);
  }
  return { tags, text: rest.join(" ") };
}

/** Synchronous title/preview search over convStore metas; supports `tag:` filters. Title matches rank first. */
export function searchConversations(query: string, opts: { mode?: ConvMode; convIds?: string[]; includeArchived?: boolean; limit?: number } = {}): Conversation[] {
  const { tags, text } = parseSearchQuery(query);
  const matcher = makeMatcher(text);
  const allowed = opts.convIds ? new Set(opts.convIds) : null;
  const scored: { c: Conversation; rank: number }[] = [];
  for (const c of Object.values(convStore.get().byId)) {
    if (allowed && !allowed.has(c.id)) continue;
    if (opts.mode && c.mode !== opts.mode) continue;
    if (c.archived && !opts.includeArchived) continue;
    if (tags.length) {
      const ct = (c.tags ?? []).map((t) => t.toLowerCase());
      if (!tags.every((t) => ct.includes(t))) continue;
    }
    if (!matcher) {
      scored.push({ c, rank: 2 });
      continue;
    }
    if (findMatch(c.title, matcher)) scored.push({ c, rank: 0 });
    else if (findMatch(c.preview, matcher) || findMatch(c.workspace ?? "", matcher)) scored.push({ c, rank: 1 });
  }
  scored.sort((a, b) => a.rank - b.rank || b.c.updatedAt - a.c.updatedAt);
  const out = scored.map((s) => s.c);
  return opts.limit ? out.slice(0, opts.limit) : out;
}

/* ───────────────────────── message search (worker) */

let worker: Worker | null = null;
let workerBroken = false;
let nextId = 1;
const handlers = new Map<number, { onHits: (h: SearchHit[]) => void; resolve: (n: number) => void; reject: (e: Error) => void }>();

function getWorker(): Worker | null {
  if (worker || workerBroken) return worker;
  if (typeof Worker === "undefined") return null;
  try {
    worker = new Worker(new URL("./search.worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = (e: MessageEvent<WorkerOut>) => {
      const msg = e.data;
      const h = handlers.get(msg.id);
      if (!h) return;
      if (msg.type === "hits") h.onHits(msg.hits);
      else if (msg.type === "done") {
        handlers.delete(msg.id);
        h.resolve(msg.count);
      } else {
        handlers.delete(msg.id);
        h.reject(new Error(msg.message));
      }
    };
    worker.onerror = () => {
      for (const [, h] of handlers) h.reject(new Error("Search worker failed"));
      handlers.clear();
      worker?.terminate();
      worker = null;
      workerBroken = true;
    };
  } catch {
    worker = null;
    workerBroken = true;
  }
  return worker;
}

/** Terminates the worker (rebuildSearchIndex); the next search starts a fresh one. */
export function resetSearch(): void {
  for (const [, h] of handlers) h.resolve(0);
  handlers.clear();
  worker?.terminate();
  worker = null;
  workerBroken = false;
}

/** Conversation ids to scan, newest first. */
function scanOrder(opts: { mode?: ConvMode; convIds?: string[] }): string[] {
  const all = Object.values(convStore.get().byId).filter((c) => !c.incognito && (!opts.mode || c.mode === opts.mode));
  const allowed = opts.convIds ? new Set(opts.convIds) : null;
  return all
    .filter((c) => !allowed || allowed.has(c.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((c) => c.id);
}

/** Streams hits (batches of 20) from the worker; cancel() stops it. `done` resolves with the hit count (0 when cancelled). */
export function searchMessages(
  query: string,
  opts: { mode?: ConvMode; convIds?: string[]; role?: Role; limit?: number },
  onHits: (hits: SearchHit[]) => void,
): { cancel(): void; done: Promise<number> } {
  const id = nextId++;
  let cancelled = false;
  let settle: (n: number) => void = () => {};
  const done = new Promise<number>((resolve, reject) => {
    settle = resolve;
    const start = async () => {
      // unflushed rows would be invisible to the scan
      await persistQueue.flush().catch(() => {});
      if (cancelled) return resolve(0);
      const req = { query, convIds: scanOrder(opts), role: opts.role, limit: opts.limit };
      const w = getWorker();
      if (w) {
        handlers.set(id, { onHits: (h) => !cancelled && onHits(h), resolve, reject });
        w.postMessage({ type: "search", id, req } satisfies WorkerIn);
        return;
      }
      // fallback: same scan on the main thread (tests, environments without module workers)
      scanMessages(req, (h) => !cancelled && onHits(h), () => cancelled).then(resolve, reject);
    };
    void start();
  });
  return {
    cancel() {
      if (cancelled) return;
      cancelled = true;
      if (handlers.has(id)) {
        handlers.delete(id);
        worker?.postMessage({ type: "cancel", id } satisfies WorkerIn);
        settle(0);
      }
    },
    done,
  };
}

/* ───────────────────────── knowledge */

const knowledgeCache = new Map<string, KnowledgeChunk[]>();
onKnowledgeChanged((projectId) => knowledgeCache.delete(projectId));

export async function retrieveKnowledge(projectId: string, query: string, budgetTokens: number): Promise<{ chunks: KnowledgeChunk[]; whole: boolean }> {
  let chunks = knowledgeCache.get(projectId);
  if (!chunks) {
    chunks = await repo.loadKnowledge(projectId);
    knowledgeCache.set(projectId, chunks);
  }
  return selectKnowledge(chunks, query, budgetTokens);
}
