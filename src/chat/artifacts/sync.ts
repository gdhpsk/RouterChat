// Artifact store actions: detection on message completion, lazy creation from cards, auto-open (§2.9).
import type { ArtifactType } from "../../core/types";
import { engine, hasEngine, type EngineEvent } from "../../core/engine";
import { getMessage, patchMessage, upsertArtifact } from "../../state/actions";
import { artifactStore, convStore, settingsStore, uiStore } from "../../state/stores";
import { openArtifact } from "../../state/ui";
import { artifactIndex, detectArtifacts, fenceCandidate, planUpsert, versionKey, type FenceCandidate } from "./detect";

/** Find the stored artifact version for a fence of a message. */
export function lookupArtifact(msgId: string, lang: string | undefined, code: string): { id: string; version: number } | undefined {
  return artifactIndex(artifactStore.get().byId).get(versionKey(msgId, lang, code));
}

/** Creates (or finds) the artifact for a fence; `force` turns any fence into a code artifact ("Open as artifact"). */
export function ensureArtifact(
  convId: string,
  msgId: string,
  lang: string | undefined,
  info: string | undefined,
  code: string,
  force?: ArtifactType,
): { id: string; version: number } | null {
  const existing = lookupArtifact(msgId, lang, code);
  if (existing) return existing;
  let c: FenceCandidate | null = fenceCandidate(lang, info, code);
  if (!c && force) c = { type: force, language: (lang ?? "").toLowerCase(), title: force === "code" ? `${lang ? lang.toUpperCase() + " " : ""}snippet` : "Artifact", explicitTitle: false };
  if (!c) return null;
  const plan = planUpsert(artifactStore.get().byId, convId, msgId, { ...c, content: code }, Date.now());
  if ("existing" in plan) return plan.existing;
  upsertArtifact(plan.artifact);
  return { id: plan.artifact.id, version: plan.version };
}

/** Detects fenced artifacts in a finished assistant message and stores them. Returns the ids (in order). */
export function syncMessageArtifacts(convId: string, msgId: string): string[] {
  const msg = getMessage(convId, msgId);
  if (!msg || msg.role !== "assistant" || msg.pending || !msg.content) return [];
  const candidates = detectArtifacts(msg.content);
  const ids: string[] = [];
  for (const c of candidates) {
    const plan = planUpsert(artifactStore.get().byId, convId, msgId, c, Date.now());
    if ("existing" in plan) {
      if (!ids.includes(plan.existing.id)) ids.push(plan.existing.id);
      continue;
    }
    upsertArtifact(plan.artifact);
    if (!ids.includes(plan.artifact.id)) ids.push(plan.artifact.id);
  }
  const prev = msg.artifactIds ?? [];
  const merged = [...prev, ...ids.filter((id) => !prev.includes(id))];
  if (merged.length !== prev.length) patchMessage(convId, msgId, { artifactIds: merged }, { persist: "idle" });
  return ids;
}

const openedTurns = new Set<string>();

function onEngineEvent(e: EngineEvent): void {
  if (e.type !== "message:done") return;
  const ids = syncMessageArtifacts(e.convId, e.msgId);
  if (!ids.length) return;
  const msg = getMessage(e.convId, e.msgId);
  const turn = msg?.turnId ?? e.msgId;
  if (openedTurns.has(turn)) return;
  openedTurns.add(turn);
  if (openedTurns.size > 500) openedTurns.delete(openedTurns.values().next().value as string);
  const conv = convStore.get().byId[e.convId];
  if (!conv || !settingsStore.get().artifactsAutoOpen) return;
  if (uiStore.get().activeId !== e.convId || uiStore.get().page.kind !== "app") return;
  // openArtifact only toggles the inspector; it never moves focus away from the composer
  openArtifact(ids[0], null);
}

/** Subscribes to engine events once the engine exists (P99 may register before or after setEngine). */
export function startArtifactSync(): () => void {
  let off: (() => void) | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let tries = 0;
  const attach = () => {
    if (stopped) return;
    if (hasEngine()) {
      off = engine().on(onEngineEvent);
      return;
    }
    if (++tries < 600) timer = setTimeout(attach, 100);
  };
  attach();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    off?.();
  };
}
