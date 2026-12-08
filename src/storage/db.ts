// IndexedDB "routerchat" (v1 of the new DB) with a tiny promise wrapper (P01, no dependency).
// Imported by the main thread and by search.worker.ts; must stay free of React and app state.

export const DB_NAME = "routerchat";
export const DB_VERSION = 1;

export type StoreName =
  | "meta"
  | "convs"
  | "messages"
  | "blobs"
  | "debug"
  | "kv"
  | "projects"
  | "assistants"
  | "prompts"
  | "memory"
  | "knowledge"
  | "artifacts"
  | "usage";

export const ALL_STORES: StoreName[] = ["meta", "convs", "messages", "blobs", "debug", "kv", "projects", "assistants", "prompts", "memory", "knowledge", "artifacts", "usage"];

/** Storage-level failure mapped onto the bootstrap error codes (state/actions wraps it in BootstrapError). */
export class DbError extends Error {
  constructor(
    public code: "db_blocked" | "quota" | "open_failed" | "version_newer",
    message: string,
    public cause?: unknown,
  ) {
    super(message);
    this.name = "DbError";
  }
}

function idbFactory(): IDBFactory {
  const f = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  if (!f) throw new DbError("open_failed", "IndexedDB is not available in this environment.");
  return f;
}

function upgrade(db: IDBDatabase): void {
  const mk = (name: StoreName, keyPath: string | string[]) => (db.objectStoreNames.contains(name) ? null : db.createObjectStore(name, { keyPath }));
  mk("meta", "key");
  const convs = mk("convs", "id");
  convs?.createIndex("updatedAt", "updatedAt");
  const messages = mk("messages", "id");
  messages?.createIndex("byConv", ["convId", "seq"], { unique: false });
  mk("blobs", "hash");
  const debug = mk("debug", "msgId");
  debug?.createIndex("createdAt", "createdAt");
  mk("kv", "key");
  mk("projects", "id");
  mk("assistants", "id");
  mk("prompts", "id");
  mk("memory", "id");
  const knowledge = mk("knowledge", "id");
  knowledge?.createIndex("byProject", "projectId");
  const artifacts = mk("artifacts", "id");
  artifacts?.createIndex("byConv", "convId");
  const usage = mk("usage", "key");
  usage?.createIndex("byDay", "day");
}

function classify(err: unknown, fallback: string): DbError {
  const e = err as { name?: string; message?: string } | null;
  const name = e?.name ?? "";
  const msg = e?.message || fallback;
  if (name === "VersionError") return new DbError("version_newer", "The data was written by a newer RouterChat version.", err);
  if (name === "QuotaExceededError") return new DbError("quota", "The disk is full or storage quota was exceeded.", err);
  return new DbError("open_failed", msg, err);
}

let dbPromise: Promise<IDBDatabase> | null = null;
let dbInstance: IDBDatabase | null = null;

/** Opens (once) and upgrades the database. Rejects with DbError. */
export function openDB(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  const p = new Promise<IDBDatabase>((resolve, reject) => {
    let factory: IDBFactory;
    try {
      factory = idbFactory();
    } catch (e) {
      reject(e);
      return;
    }
    let req: IDBOpenDBRequest;
    try {
      req = factory.open(DB_NAME, DB_VERSION);
    } catch (e) {
      reject(classify(e, "Couldn't open the database."));
      return;
    }
    let blockedTimer: ReturnType<typeof setTimeout> | null = null;
    req.onupgradeneeded = () => {
      try {
        upgrade(req.result);
      } catch (e) {
        reject(classify(e, "Database upgrade failed."));
      }
    };
    req.onblocked = () => {
      // another connection (a second instance mid-upgrade) holds the database
      blockedTimer = setTimeout(() => reject(new DbError("db_blocked", "The database is in use by another RouterChat window.")), 5000);
    };
    req.onsuccess = () => {
      if (blockedTimer) clearTimeout(blockedTimer);
      const db = req.result;
      db.onversionchange = () => {
        db.close();
        if (dbInstance === db) {
          dbInstance = null;
          dbPromise = null;
        }
      };
      dbInstance = db;
      resolve(db);
    };
    req.onerror = () => {
      if (blockedTimer) clearTimeout(blockedTimer);
      reject(classify(req.error, "Couldn't open the database."));
    };
  });
  dbPromise = p;
  p.catch(() => {
    if (dbPromise === p) dbPromise = null;
  });
  return p;
}

/** Closes the cached connection (tests, resetDatabase). */
export function closeDB(): void {
  if (dbInstance) dbInstance.close();
  dbInstance = null;
  dbPromise = null;
}

export function deleteDB(): Promise<void> {
  closeDB();
  return new Promise((resolve, reject) => {
    const req = idbFactory().deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => {
      // resolves once other connections close
    };
  });
}

export function reqP<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

export function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
  });
}

/** Runs `fn` inside one transaction and resolves with its result once the transaction completed. */
export async function withTx<T>(stores: StoreName | StoreName[], mode: IDBTransactionMode, fn: (tx: IDBTransaction) => T | Promise<T>): Promise<T> {
  const db = await openDB();
  const tx = db.transaction(stores, mode);
  const done = txDone(tx);
  let result: T;
  try {
    result = await fn(tx);
  } catch (e) {
    try {
      tx.abort();
    } catch {
      /* already finished */
    }
    await done.catch(() => {});
    throw e;
  }
  await done;
  return result;
}

export async function getOne<T>(store: StoreName, key: IDBValidKey): Promise<T | undefined> {
  return withTx(store, "readonly", (tx) => reqP(tx.objectStore(store).get(key) as IDBRequest<T | undefined>));
}

export async function getAll<T>(store: StoreName): Promise<T[]> {
  return withTx(store, "readonly", (tx) => reqP(tx.objectStore(store).getAll() as IDBRequest<T[]>));
}

export async function putOne(store: StoreName, value: unknown): Promise<void> {
  await withTx(store, "readwrite", (tx) => {
    tx.objectStore(store).put(value);
  });
}

export async function deleteOne(store: StoreName, key: IDBValidKey): Promise<void> {
  await withTx(store, "readwrite", (tx) => {
    tx.objectStore(store).delete(key);
  });
}

/** Iterates a cursor; `fn` returns false to stop. */
export function iterate(source: IDBObjectStore | IDBIndex, query: IDBKeyRange | null, dir: IDBCursorDirection, fn: (c: IDBCursorWithValue) => boolean | void): Promise<void> {
  return new Promise((resolve, reject) => {
    const r = source.openCursor(query, dir);
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return resolve();
      if (fn(c) === false) return resolve();
      c.continue();
    };
    r.onerror = () => reject(r.error);
  });
}

/** Key range over the `byConv` index ([convId, seq]); `toSeq` exclusive. */
export function convRange(convId: string, toSeq?: number): IDBKeyRange {
  return toSeq === undefined ? IDBKeyRange.bound([convId, -Infinity], [convId, Infinity]) : IDBKeyRange.bound([convId, -Infinity], [convId, toSeq], false, true);
}
