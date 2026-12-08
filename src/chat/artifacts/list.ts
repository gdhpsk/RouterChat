// Per-conversation artifact lists (memoized per artifact map identity); entry-reachable for the pane badge.
import type { Artifact } from "../../core/types";
import { artifactStore } from "../../state/stores";

const listMemo = new WeakMap<Record<string, Artifact>, Map<string, Artifact[]>>();

/** The conversation's artifacts, most recently updated first. */
export function artifactsOf(byId: Record<string, Artifact>, convId: string | null): Artifact[] {
  if (!convId) return [];
  let per = listMemo.get(byId);
  if (!per) listMemo.set(byId, (per = new Map()));
  let list = per.get(convId);
  if (!list) {
    list = Object.values(byId)
      .filter((a) => a.convId === convId)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    per.set(convId, list);
  }
  return list;
}

/** Badge for the pane tab: artifact count of the conversation (null = none). */
export function artifactCount(convId: string | null): number | null {
  const n = artifactsOf(artifactStore.get().byId, convId).length;
  return n || null;
}
