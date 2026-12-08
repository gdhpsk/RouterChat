// P12 public surface (§4.7): SettingsPage (lazy), registerSettings (sections + commands).
// This module is entry-reachable, so it holds only metadata and lazy loaders; every UI file is a separate chunk.
import { createElement, lazy, Suspense, type ComponentType } from "react";
import type { SettingsSection } from "../core/types";
import { settingsStore } from "../state/stores";
import { openPage, openSettings } from "../state/ui";
import { registerCommands, type CommandDef } from "../ui/registry/commands";
import { setBindingsSource } from "../ui/registry/keymap";
import { registerSettingsSection } from "../ui/registry/settingsSections";
import { SECTION_META, SECTION_TITLES, type SectionMeta } from "./entries";

type SectionComponent = ComponentType<{ anchor?: string }>;

const LOADERS: Record<SectionMeta["id"], () => Promise<{ default: SectionComponent }>> = {
  general: () => import("./sections/General"),
  appearance: () => import("./sections/Appearance"),
  providers: () => import("./sections/Providers"),
  models: () => import("./sections/Models"),
  "chat-defaults": () => import("./sections/ChatDefaults"),
  agent: () => import("./sections/Agent"),
  connectors: () => import("./sections/Connectors"),
  computer: () => import("./sections/Computer"),
  keyboard: () => import("./sections/Keyboard"),
  usage: () => import("./sections/Usage"),
  data: () => import("./sections/Data"),
  about: () => import("./sections/About"),
};

const LazySettingsPage = lazy(() => import("./SettingsPage").then((m) => ({ default: m.SettingsPageImpl })));

/** Full-page settings (§2.13). Rendered by P09's AppLayout for `uiStore.page.kind === "settings"`; loads lazily. */
export function SettingsPage(): JSX.Element {
  return createElement(Suspense, { fallback: null }, createElement(LazySettingsPage));
}

const ALL_SECTIONS: SettingsSection[] = [...SECTION_META.map((m) => m.id), "remote"];

/** Registers the core settings sections (all except `remote`, P16) and the settings commands. Returns unregister. */
export function registerSettings(): () => void {
  const undo: (() => void)[] = [];
  for (const m of SECTION_META) {
    undo.push(
      registerSettingsSection({
        id: m.id,
        title: m.title,
        icon: m.icon,
        order: m.order,
        component: lazy(LOADERS[m.id]),
        entries: m.entries,
      }),
    );
  }

  const commands: CommandDef[] = ALL_SECTIONS.map((id) => ({
    id: `settings.open.${id}`,
    title: `Settings: ${SECTION_TITLES[id]}`,
    section: "Settings" as const,
    icon: "settings" as const,
    keywords: ["settings", "preferences", "options", ...(SECTION_META.find((m) => m.id === id)?.entries.flatMap((e) => e.keywords ?? []).slice(0, 12) ?? [])],
    run: () => openSettings(id),
  }));
  commands.push(
    {
      id: "app.onboarding",
      title: "Run setup again",
      section: "General",
      icon: "sparkles",
      keywords: ["onboarding", "welcome", "first run", "setup"],
      run: () => openPage({ kind: "onboarding", step: 0 }),
    },
    {
      id: "usage.open",
      title: "Usage & spend",
      section: "General",
      icon: "chart",
      keywords: ["cost", "spend", "budget", "usage", "money"],
      run: () => openSettings("usage"),
    },
  );
  undo.push(registerCommands(commands));

  // Settings ▸ Keyboard reads effective keys even before the keymap is installed (same source as installKeymap)
  setBindingsSource(() => settingsStore.get().keybindings);

  return () => {
    for (const u of undo.splice(0).reverse()) u();
  };
}

export { SECTION_META } from "./entries";
