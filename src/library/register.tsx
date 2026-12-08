// registerLibrary(): slots, library/prompt commands and settings-search entries (§5 P14, §4.7).
import { lazy, Suspense } from "react";
import { libraryStore } from "../state/stores";
import { openLibrary } from "../state/ui";
import { registerCommands } from "../ui/registry/commands";
import { registerSettingsSearchEntries, type ExternalSettingsEntry } from "../ui/registry/settingsSections";
import { registerSlot, type SlotProps } from "../ui/registry/slots";
import { ARTIFACTS_TAB_ITEM, listAssistants } from "./actions";
import { AssistantPicker } from "./AssistantPicker";
import { startPromptCommandSync, staticLibraryCommands } from "./commands";
import { PromptPicker } from "./PromptPicker";
import { normalizeShortcut, promptSummary } from "./prompts";

const LazyProjectEditor = lazy(() => import("./ProjectEditor"));

/** The editor sheet is a lazy chunk; nothing is shown until it has loaded. */
function ProjectEditorSlot(p: SlotProps["project-editor"]): JSX.Element {
  return (
    <Suspense fallback={null}>
      <LazyProjectEditor projectId={p.projectId} onClose={p.onClose} />
    </Suspense>
  );
}

/** Settings search: "Library ▸ …" pages plus every assistant and prompt by name (opens it in the Library). */
export function librarySearchEntries(): ExternalSettingsEntry[] {
  const lib = libraryStore.get();
  const out: ExternalSettingsEntry[] = [
    { group: "Library", label: "Library ▸ Assistants", description: "Assistants bundle a model, instructions and tools", keywords: ["assistant", "preset", "persona", "presets"], open: () => openLibrary("assistants") },
    { group: "Library", label: "Library ▸ Prompts", description: "Saved prompts with variables", keywords: ["prompt", "template", "snippet", "slash"], open: () => openLibrary("prompts") },
    { group: "Library", label: "Library ▸ Projects", description: "Shared instructions and knowledge files", keywords: ["project", "knowledge", "files", "folder"], open: () => openLibrary("projects") },
    { group: "Library", label: "Library ▸ Memory", description: "Facts the model remembers", keywords: ["memory", "remember", "facts"], open: () => openLibrary("memory") },
    { group: "Library", label: "Library ▸ Artifacts", description: "Artifacts and generated images across chats", keywords: ["artifact", "artifacts", "image", "images", "gallery", "html", "svg", "mermaid"], open: () => openLibrary("assistants", ARTIFACTS_TAB_ITEM) },
  ];
  for (const a of listAssistants(lib.assistants)) {
    out.push({ group: "Library ▸ Assistants", label: `${a.emoji} ${a.name}`, description: a.description, keywords: ["assistant", a.name], open: () => openLibrary("assistants", a.id) });
  }
  for (const p of Object.values(lib.prompts).sort((x, y) => x.name.localeCompare(y.name))) {
    const kw = ["prompt", p.name, ...p.tags];
    if (p.shortcut) kw.push(`/${normalizeShortcut(p.shortcut)}`);
    out.push({ group: "Library ▸ Prompts", label: p.name, description: promptSummary(p, 100), keywords: kw, open: () => openLibrary("prompts", p.id) });
  }
  for (const p of Object.values(lib.projects).sort((x, y) => x.name.localeCompare(y.name))) {
    out.push({ group: "Library ▸ Projects", label: `${p.emoji ? `${p.emoji} ` : ""}${p.name}`, description: p.archived ? "Archived project" : "Project", keywords: ["project", p.name], open: () => openLibrary("projects", p.id) });
  }
  return out;
}

/** Called once by P99 at startup; returns the unregister function. */
export function registerLibrary(): () => void {
  const offs: (() => void)[] = [];
  offs.push(registerCommands(staticLibraryCommands()));
  offs.push(registerSlot("assistant-picker", AssistantPicker));
  offs.push(registerSlot("prompt-picker", PromptPicker));
  offs.push(registerSlot("project-editor", ProjectEditorSlot));
  offs.push(registerSettingsSearchEntries(librarySearchEntries));
  offs.push(startPromptCommandSync());
  return () => {
    for (const f of offs.reverse()) f();
  };
}
