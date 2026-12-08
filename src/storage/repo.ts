// ChatRepo (internal): the read side of storage. Writes go through PersistQueue (or explicit transactions
// for bulk operations). Keeping reads here lets a Rust/SQLite backend replace IndexedDB later (D2).
import type { Artifact, Assistant, ChatMessage, Conversation, KnowledgeChunk, MemoryItem, Project, PromptTemplate, UsageRow } from "../core/types";
import { convRange, getAll, getOne, iterate, openDB, reqP, txDone, withTx, type StoreName } from "./db";

export interface KvRecord<T = unknown> {
  key: string;
  value: T;
}

export interface SchemaMeta {
  key: "schema";
  version: number;
  migrating?: boolean;
  migrationAttempts?: number;
  migrationSkipped?: boolean;
  migratedFromV1At?: number;
  legacyDeleteAfter?: number;
  /** last time the legacy-key deletion check failed (rechecked weekly) */
  legacyCheckFailedAt?: number;
  legacyDeleted?: boolean;
}

export interface MigratedMeta {
  key: "migrated";
  ids: Record<string, { newId: string; messages: number }>;
  /** titles of legacy conversations that failed to convert */
  failed?: { id: string; title: string }[];
}

export interface LegacyBackupMeta {
  key: "legacyBackup";
  path?: string;
}

export const repo = {
  async meta<T>(key: string): Promise<T | undefined> {
    return getOne<T>("meta", key);
  },
  async putMeta<T extends { key: string }>(value: T): Promise<void> {
    await withTx("meta", "readwrite", (tx) => {
      tx.objectStore("meta").put(value);
    });
  },
  loadConversations(): Promise<Conversation[]> {
    return getAll<Conversation>("convs");
  },
  getConversation(id: string): Promise<Conversation | undefined> {
    return getOne<Conversation>("convs", id);
  },
  /** All message rows of a conversation in seq order. The read transaction is created synchronously after the DB is open. */
  async loadMessages(convId: string): Promise<ChatMessage[]> {
    const db = await openDB();
    const tx = db.transaction("messages", "readonly");
    const r = tx.objectStore("messages").index("byConv").getAll(convRange(convId));
    return reqP(r as IDBRequest<ChatMessage[]>);
  },
  async loadMessagesMany(convIds: string[]): Promise<Record<string, ChatMessage[]>> {
    const db = await openDB();
    const tx = db.transaction("messages", "readonly");
    const idx = tx.objectStore("messages").index("byConv");
    const out: Record<string, ChatMessage[]> = {};
    await Promise.all(
      convIds.map(async (id) => {
        out[id] = await reqP(idx.getAll(convRange(id)) as IDBRequest<ChatMessage[]>);
      }),
    );
    return out;
  },
  async messageKeys(): Promise<Set<string>> {
    const keys = await withTx("messages", "readonly", (tx) => reqP(tx.objectStore("messages").getAllKeys()));
    return new Set(keys.map(String));
  },
  async convKeys(): Promise<Set<string>> {
    const keys = await withTx("convs", "readonly", (tx) => reqP(tx.objectStore("convs").getAllKeys()));
    return new Set(keys.map(String));
  },
  async getMessages(ids: string[]): Promise<(ChatMessage | undefined)[]> {
    if (!ids.length) return [];
    return withTx("messages", "readonly", (tx) => {
      const os = tx.objectStore("messages");
      return Promise.all(ids.map((id) => reqP(os.get(id) as IDBRequest<ChatMessage | undefined>)));
    });
  },
  loadProjects: () => getAll<Project>("projects"),
  loadAssistants: () => getAll<Assistant>("assistants"),
  loadPrompts: () => getAll<PromptTemplate>("prompts"),
  loadMemory: () => getAll<MemoryItem>("memory"),
  loadArtifacts: () => getAll<Artifact>("artifacts"),
  async loadKnowledge(projectId: string): Promise<KnowledgeChunk[]> {
    return withTx("knowledge", "readonly", (tx) => reqP(tx.objectStore("knowledge").index("byProject").getAll(IDBKeyRange.only(projectId)) as IDBRequest<KnowledgeChunk[]>));
  },
  async kvGet<T>(key: string): Promise<T | undefined> {
    const r = await getOne<KvRecord<T>>("kv", key);
    return r ? r.value : undefined;
  },
  async kvSet(key: string, value: unknown): Promise<void> {
    await withTx("kv", "readwrite", (tx) => {
      if (value === undefined) tx.objectStore("kv").delete(key);
      else tx.objectStore("kv").put({ key, value } satisfies KvRecord);
    });
  },
  getUsage(key: string): Promise<UsageRow | undefined> {
    return getOne<UsageRow>("usage", key);
  },
  async queryUsage(fromDay: string, toDay: string): Promise<UsageRow[]> {
    return withTx("usage", "readonly", (tx) => reqP(tx.objectStore("usage").index("byDay").getAll(IDBKeyRange.bound(fromDay, toDay)) as IDBRequest<UsageRow[]>));
  },
  /** Generic bulk write: puts then deletes, one transaction. */
  async bulk(writes: { store: StoreName; put?: unknown[]; del?: IDBValidKey[] }[]): Promise<void> {
    const stores = [...new Set(writes.map((w) => w.store))];
    if (!stores.length) return;
    const db = await openDB();
    const tx = db.transaction(stores, "readwrite");
    const done = txDone(tx);
    for (const w of writes) {
      const os = tx.objectStore(w.store);
      for (const k of w.del ?? []) os.delete(k);
      for (const v of w.put ?? []) os.put(v);
    }
    await done;
  },
  async clearStores(stores: StoreName[]): Promise<void> {
    await withTx(stores, "readwrite", (tx) => {
      for (const s of stores) tx.objectStore(s).clear();
    });
  },
  /** Deletes kv rows whose key starts with `prefix`. */
  async kvDeletePrefix(prefix: string): Promise<void> {
    await withTx("kv", "readwrite", async (tx) => {
      const os = tx.objectStore("kv");
      await iterate(os, IDBKeyRange.bound(prefix, prefix + "￿"), "next", (c) => {
        c.delete();
      });
    });
  },
  async count(store: StoreName): Promise<number> {
    return withTx(store, "readonly", (tx) => reqP(tx.objectStore(store).count()));
  },
};
