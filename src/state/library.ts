// Library actions (§4.2): projects, assistants, prompts, memory, knowledge chunks. No hooks here.
import type { Assistant, Conversation, KnowledgeChunk, MemoryItem, Project, PromptTemplate } from "../core/types";
import { withTx } from "../storage/db";
import { persistQueue } from "../storage/persistQueue";
import { BUILTIN_ASSISTANTS, BUILTIN_IDS } from "./builtins";
import { convStore, libraryStore } from "./stores";

export { BUILTIN_ASSISTANTS };

const now = () => Date.now();

/* knowledge chunk cache per project (retrieveKnowledge); invalidated on writes */
const knowledgeListeners = new Set<(projectId: string) => void>();

/** search/knowledge.ts subscribes to drop its cache. */
export function onKnowledgeChanged(fn: (projectId: string) => void): () => void {
  knowledgeListeners.add(fn);
  return () => {
    knowledgeListeners.delete(fn);
  };
}

function knowledgeChanged(projectId: string): void {
  for (const f of knowledgeListeners) f(projectId);
}

export function upsertProject(p: Project): void {
  libraryStore.set((s) => ({ ...s, projects: { ...s.projects, [p.id]: p } }));
  persistQueue.put("projects", p.id, p);
}

/** Deletes the project, its knowledge chunks and project-scoped memory; its conversations stay (projectId cleared). */
export function deleteProject(id: string): void {
  const lib = libraryStore.get();
  if (!lib.projects[id]) return;
  const scopedMemory = Object.values(lib.memory).filter((m) => typeof m.scope === "object" && m.scope.projectId === id);
  libraryStore.set((s) => {
    const projects = { ...s.projects };
    delete projects[id];
    const memory = { ...s.memory };
    for (const m of scopedMemory) delete memory[m.id];
    return { ...s, projects, memory };
  });
  persistQueue.del("projects", id);
  for (const m of scopedMemory) persistQueue.del("memory", m.id);
  const convs = Object.values(convStore.get().byId).filter((c) => c.projectId === id);
  if (convs.length) {
    convStore.set((s) => {
      const byId = { ...s.byId };
      for (const c of convs) {
        const next: Conversation = { ...c };
        delete next.projectId;
        byId[c.id] = next;
        if (!next.incognito) persistQueue.put("convs", c.id, next);
      }
      return { ...s, byId };
    });
  }
  void withTx("knowledge", "readwrite", (tx) => {
    const idx = tx.objectStore("knowledge").index("byProject");
    const r = idx.openKeyCursor(IDBKeyRange.only(id));
    const os = tx.objectStore("knowledge");
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return;
      os.delete(c.primaryKey);
      c.continue();
    };
  })
    .then(() => knowledgeChanged(id))
    .catch((e) => console.error("RouterChat: knowledge cleanup failed", e));
}

/** Editing a built-in stores an edited copy (still `builtIn: true`). */
export function upsertAssistant(a: Assistant): void {
  libraryStore.set((s) => ({ ...s, assistants: { ...s.assistants, [a.id]: a } }));
  persistQueue.put("assistants", a.id, a);
}

/** Built-ins can't be deleted: deleting an edited built-in restores the original. */
export function deleteAssistant(id: string): void {
  const builtin = BUILTIN_IDS.has(id) ? BUILTIN_ASSISTANTS.find((a) => a.id === id) : undefined;
  libraryStore.set((s) => {
    const assistants = { ...s.assistants };
    if (builtin) assistants[id] = builtin;
    else delete assistants[id];
    return { ...s, assistants };
  });
  persistQueue.del("assistants", id);
}

export function upsertPrompt(p: PromptTemplate): void {
  libraryStore.set((s) => ({ ...s, prompts: { ...s.prompts, [p.id]: p } }));
  persistQueue.put("prompts", p.id, p);
}

export function deletePrompt(id: string): void {
  if (!libraryStore.get().prompts[id]) return;
  libraryStore.set((s) => {
    const prompts = { ...s.prompts };
    delete prompts[id];
    return { ...s, prompts };
  });
  persistQueue.del("prompts", id);
}

export function markPromptUsed(id: string): void {
  const p = libraryStore.get().prompts[id];
  if (!p) return;
  upsertPrompt({ ...p, lastUsedAt: now(), useCount: (p.useCount ?? 0) + 1 });
}

export function upsertMemory(m: MemoryItem): void {
  libraryStore.set((s) => ({ ...s, memory: { ...s.memory, [m.id]: m } }));
  persistQueue.put("memory", m.id, m);
}

export function deleteMemory(id: string): void {
  if (!libraryStore.get().memory[id]) return;
  libraryStore.set((s) => {
    const memory = { ...s.memory };
    delete memory[id];
    return { ...s, memory };
  });
  persistQueue.del("memory", id);
}

/** Replaces all chunks of one knowledge file. */
export async function putKnowledgeChunks(projectId: string, fileId: string, chunks: KnowledgeChunk[]): Promise<void> {
  await withTx("knowledge", "readwrite", (tx) => {
    const os = tx.objectStore("knowledge");
    const r = os.index("byProject").openCursor(IDBKeyRange.only(projectId));
    r.onsuccess = () => {
      const c = r.result;
      if (!c) {
        for (const ch of chunks) os.put({ ...ch, projectId, fileId });
        return;
      }
      if ((c.value as KnowledgeChunk).fileId === fileId) c.delete();
      c.continue();
    };
  });
  knowledgeChanged(projectId);
}

/** Deletes a knowledge file's chunks and removes it from the project's file list. */
export async function deleteKnowledgeFile(projectId: string, fileId: string): Promise<void> {
  await withTx("knowledge", "readwrite", (tx) => {
    const r = tx.objectStore("knowledge").index("byProject").openCursor(IDBKeyRange.only(projectId));
    r.onsuccess = () => {
      const c = r.result;
      if (!c) return;
      if ((c.value as KnowledgeChunk).fileId === fileId) c.delete();
      c.continue();
    };
  });
  const p = libraryStore.get().projects[projectId];
  if (p && p.knowledge.some((k) => k.id === fileId)) upsertProject({ ...p, knowledge: p.knowledge.filter((k) => k.id !== fileId), updatedAt: now() });
  knowledgeChanged(projectId);
}
