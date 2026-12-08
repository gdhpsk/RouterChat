/**
 * Custom overlays (§4.6.7): component for uiStore.overlay {kind:"custom", id}. P09's OverlayHost renders it
 * inside a Layer + ErrorBoundary; close via closeOverlay().
 */
import type { ComponentType } from "react";

export type OverlayComponent = ComponentType<{ props?: Record<string, unknown>; onClose: () => void }>;

const overlays = new Map<string, OverlayComponent>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const l of [...listeners]) l();
}

export function registerOverlay(id: string, component: OverlayComponent): () => void {
  if (overlays.has(id)) {
    const msg = `overlay "${id}" is already registered`;
    if (import.meta.env?.DEV) throw new Error(msg);
    console.error(`[overlays] ${msg}`);
    return () => {};
  }
  overlays.set(id, component);
  emit();
  return () => {
    if (overlays.get(id) === component) {
      overlays.delete(id);
      emit();
    }
  };
}

export function getOverlay(id: string): OverlayComponent | undefined {
  return overlays.get(id);
}

/** notified when overlays are (un)registered (OverlayHost may subscribe) */
export function subscribeOverlays(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
