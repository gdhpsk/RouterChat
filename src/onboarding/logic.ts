// Pure onboarding logic (§2.14): step-2 branches, the model choice and the final settings. Unit-tested.
import type { ConvMode, ModelRef, Settings } from "../core/types";
import type { KeyFieldState } from "../settings/providers/keyState";

export const ONBOARDING_STEPS = 4;
export const QUICK_ASK_DEFAULT = "Ctrl+Alt+Space";

export interface DetectedLocal {
  id: string;
  label: string;
  /** models listed by the server (0 while loading) */
  count: number;
}

export type ProviderStepAction = "retry" | "continue-local" | "skip" | "continue";

export interface ProviderStepView {
  /** "Can't reach OpenRouter" banner */
  unreachable: boolean;
  /** buttons in the footer / banner, in display order */
  actions: ProviderStepAction[];
  /** key stored (valid, or saved but unverified) */
  keyReady: boolean;
}

/**
 * Step 2 branches. Offline (navigator offline or the last cloud request failed) or a key that was saved but could not be
 * verified → "Can't reach OpenRouter · Retry · Continue with local models" (only with a detected local server) or
 * "Skip for now". Otherwise Continue is offered once a key is stored or a local server is selected; Skip always works.
 */
export function providerStepView(o: { online: boolean; key: KeyFieldState; hasStoredKey: boolean | null; locals: readonly DetectedLocal[]; validating?: boolean }): ProviderStepView {
  const keyReady = o.key.kind === "valid" || o.key.kind === "unverified" || o.hasStoredKey === true;
  const unreachable = (!o.online && o.key.kind !== "valid") || o.key.kind === "unverified";
  if (unreachable) {
    return { unreachable, keyReady, actions: ["retry", o.locals.length ? "continue-local" : "skip"] };
  }
  if (keyReady || o.locals.length) return { unreachable, keyReady, actions: ["continue"] };
  return { unreachable, keyReady, actions: ["skip"] };
}

/** "Use Ollama · 3 models" */
export function localLabel(l: DetectedLocal): string {
  return l.count > 0 ? `Use ${l.label} · ${l.count.toLocaleString()} model${l.count === 1 ? "" : "s"}` : `Use ${l.label}`;
}

/**
 * The chosen card sets both default models; the curated six become favorites (in card order, before existing favorites,
 * without duplicates).
 */
export function applyModelChoice(s: Settings, ref: ModelRef, curated: readonly (ModelRef | null)[]): Settings {
  const favs: ModelRef[] = [];
  for (const r of [...curated, ...s.favorites]) if (r && !favs.includes(r)) favs.push(r);
  if (!favs.includes(ref)) favs.unshift(ref);
  return { ...s, defaultModels: { chat: ref, workspace: ref }, favorites: favs };
}

/** Final step: startup mode, quick-ask hotkey and the done flag. */
export function finishSettings(s: Settings, o: { startupMode: ConvMode | null; quickAsk: boolean }): Settings {
  return {
    ...s,
    startupMode: o.startupMode ?? s.startupMode,
    desktop: { ...s.desktop, quickAskHotkey: o.quickAsk ? s.desktop.quickAskHotkey ?? QUICK_ASK_DEFAULT : null },
    onboardingDone: true,
  };
}

/** step index clamp (pages store 0-based steps) */
export function clampStep(step: number): number {
  return Math.max(0, Math.min(ONBOARDING_STEPS - 1, Math.floor(Number.isFinite(step) ? step : 0)));
}

/* ───────────────────────── Getting started checklist (§2.14) */

export type ChecklistId = "send" | "workspace" | "connector" | "phone" | "palette";

export const CHECKLIST: { id: ChecklistId; label: string }[] = [
  { id: "send", label: "Send a message" },
  { id: "workspace", label: "Try a workspace" },
  { id: "connector", label: "Add a connector" },
  { id: "phone", label: "Pair your phone" },
  { id: "palette", label: "Learn Ctrl+K" },
];

export const TIP_DISMISSED = "getting-started";
export const tipKey = (id: ChecklistId) => `getting-started:${id}`;
export const CHECKLIST_DAYS = 7;

/** Items done: remembered ticks in `dismissedTips` plus what the current state already shows. */
export function checklistDone(o: { tips: readonly string[]; anySent: boolean; anyWorkspace: boolean; connectors: number; remoteOn: boolean }): Record<ChecklistId, boolean> {
  const has = (id: ChecklistId) => o.tips.includes(tipKey(id));
  return {
    send: has("send") || o.anySent,
    workspace: has("workspace") || o.anyWorkspace,
    connector: has("connector") || o.connectors > 0,
    phone: has("phone") || o.remoteOn,
    palette: has("palette"),
  };
}

/** visible: not dismissed, not all done, and less than 7 days since it first appeared */
export function checklistVisible(o: { tips: readonly string[]; since: number | null; now: number; done: Record<ChecklistId, boolean> }): boolean {
  if (o.tips.includes(TIP_DISMISSED)) return false;
  if (Object.values(o.done).every(Boolean)) return false;
  if (o.since !== null && o.now - o.since > CHECKLIST_DAYS * 86_400_000) return false;
  return true;
}
