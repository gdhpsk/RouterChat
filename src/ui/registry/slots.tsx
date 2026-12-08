/** Slots (§4.6.5): cross-package components rendered without importing another wave-2 package. */
import { useCallback, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import type { ModelPurpose, ModelRef, ParamState } from "../../core/types";
import { ErrorBoundary } from "../ErrorBoundary";

export interface SlotProps {
  "tune-editor": { mode: "conversation" | "defaults" | "assistant"; convId?: string; value?: ParamState; onChange?: (p: ParamState) => void; modelRef?: ModelRef };
  "file-preview": { root: string; path: string };
  "artifact-card": { artifactId: string };
  "assistant-picker": { convId: string | null; compact?: boolean; onPick?: () => void };
  "prompt-picker": { onPick: (templateId: string) => void };
  /** convId + purpose "conversation" → edits that conversation; otherwise controlled via value/onChange (uses pickModel for "Browse all…") */
  "model-chip": { convId: string | null; purpose?: ModelPurpose; value?: ModelRef | null; onChange?: (ref: ModelRef | null) => void; allowNone?: boolean /* utility: "Same as chat" */ };
  "remote-badge": Record<string, never>;
  "project-editor": { projectId: string | null; onClose: () => void };
  "workspace-settings": { path: string; onClose: () => void };
}
export type SlotId = keyof SlotProps;

const slots = new Map<SlotId, ComponentType<never>>();
const listeners = new Set<() => void>();

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function emit(): void {
  for (const l of [...listeners]) l();
}

export function registerSlot<K extends SlotId>(id: K, component: ComponentType<SlotProps[K]>): () => void {
  if (slots.has(id)) {
    const msg = `slot "${id}" is already registered`;
    if (import.meta.env?.DEV) throw new Error(msg);
    console.error(`[slots] ${msg}`);
    return () => {};
  }
  slots.set(id, component as ComponentType<never>);
  emit();
  return () => {
    if (slots.get(id) === (component as ComponentType<never>)) {
      slots.delete(id);
      emit();
    }
  };
}

export function getSlot<K extends SlotId>(id: K): ComponentType<SlotProps[K]> | undefined {
  return slots.get(id) as ComponentType<SlotProps[K]> | undefined;
}

export function useSlot<K extends SlotId>(id: K): ComponentType<SlotProps[K]> | undefined {
  const get = useCallback(() => getSlot(id), [id]);
  return useSyncExternalStore(subscribe, get, get);
}

/** renders the registered component or `fallback` (default null); a crash stays inside the slot */
export function Slot<K extends SlotId>(p: { id: K; props: SlotProps[K]; fallback?: ReactNode }): JSX.Element | null {
  const C = useSlot(p.id) as ComponentType<SlotProps[K]> | undefined;
  if (!C) return p.fallback === undefined || p.fallback === null ? null : <>{p.fallback}</>;
  return (
    <ErrorBoundary region={`slot:${p.id}`} compact>
      <C {...(p.props as SlotProps[K] & JSX.IntrinsicAttributes)} />
    </ErrorBoundary>
  );
}
