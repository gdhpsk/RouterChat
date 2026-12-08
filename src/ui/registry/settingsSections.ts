/** Settings section registry and settings-search entries (§4.6.4). */
import { useSyncExternalStore, type ComponentType } from "react";
import type { SettingsSection } from "../../core/types";
import type { IconName } from "../icons";

export interface SettingsEntry {
  label: string;
  description?: string;
  keywords?: string[];
  anchor: string;
}

export interface SettingsSectionDef {
  id: SettingsSection;
  title: string;
  icon: IconName;
  /** general 10, appearance 20, providers 30, models 40, chat-defaults 50, agent 90, connectors 100, computer 110, remote 120, keyboard 130, usage 140, data 150, about 160 */
  order: number;
  /** may be lazy */
  component: ComponentType<{ anchor?: string }>;
  /** for settings search */
  entries: SettingsEntry[];
}

/** extra search results that open somewhere else (P14 registers Library entries) */
export interface ExternalSettingsEntry extends Omit<SettingsEntry, "anchor"> {
  group: string;
  open: () => void;
}

const sections = new Map<string, SettingsSectionDef>();
const listeners = new Set<() => void>();
let snapshot: SettingsSectionDef[] = [];

function emit(): void {
  snapshot = [...sections.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  for (const l of [...listeners]) l();
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function registerSettingsSection(def: SettingsSectionDef): () => void {
  if (sections.has(def.id)) {
    const msg = `settings section "${def.id}" is already registered`;
    if (import.meta.env?.DEV) throw new Error(msg);
    console.error(`[settings] ${msg}`);
    return () => {};
  }
  sections.set(def.id, def);
  emit();
  return () => {
    if (sections.get(def.id) === def) {
      sections.delete(def.id);
      emit();
    }
  };
}

export function getSettingsSections(): SettingsSectionDef[] {
  return snapshot;
}

export function useSettingsSections(): SettingsSectionDef[] {
  return useSyncExternalStore(subscribe, getSettingsSections, getSettingsSections);
}

const searchProviders = new Set<() => ExternalSettingsEntry[]>();

export function registerSettingsSearchEntries(provider: () => ExternalSettingsEntry[]): () => void {
  searchProviders.add(provider);
  return () => {
    searchProviders.delete(provider);
  };
}

export function getSettingsSearchEntries(): ExternalSettingsEntry[] {
  const out: ExternalSettingsEntry[] = [];
  for (const p of searchProviders) {
    try {
      out.push(...p());
    } catch (e) {
      console.error("[settings] search entry provider failed", e);
    }
  }
  return out;
}
