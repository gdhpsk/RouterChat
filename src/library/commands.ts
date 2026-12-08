// Library commands (§4.6.2): library.open.*, prompt.new, assistant.new, project.new, chat.newWithAssistant and one
// `prompt.insert.<id>` per template (with a slash command when its shortcut is free). No React here.
import type { LibraryTab, PromptTemplate } from "../core/types";
import { libraryStore } from "../state/stores";
import { openLibrary } from "../state/ui";
import { findSlash, getCommand, registerCommand, registerCommands, type CommandDef } from "../ui/registry/commands";
import { ARTIFACTS_TAB_ITEM, insertPrompt, startChatWithAssistant } from "./actions";
import { RESERVED_SLASH_NAMES, isValidShortcutSyntax, normalizeShortcut, promptCommandId, promptSummary } from "./prompts";

const TABS: { tab: LibraryTab; title: string; icon: CommandDef["icon"]; keywords: string[] }[] = [
  { tab: "assistants", title: "Library: Assistants", icon: "bot", keywords: ["assistants", "presets", "personas", "agents"] },
  { tab: "prompts", title: "Library: Prompts", icon: "book", keywords: ["prompts", "templates", "snippets"] },
  { tab: "projects", title: "Library: Projects", icon: "folder", keywords: ["projects", "knowledge", "files"] },
  { tab: "memory", title: "Library: Memory", icon: "brain", keywords: ["memory", "facts", "remember"] },
];

export function staticLibraryCommands(): CommandDef[] {
  return [
    ...TABS.map(
      (t): CommandDef => ({
        id: `library.open.${t.tab}`,
        title: t.title,
        section: "Library",
        icon: t.icon,
        keywords: ["library", ...t.keywords],
        run: () => openLibrary(t.tab),
      }),
    ),
    {
      id: "library.open.artifacts",
      title: "Library: Artifacts",
      section: "Library",
      icon: "artifact",
      keywords: ["library", "artifacts", "images", "gallery", "code", "diagrams"],
      run: () => openLibrary("assistants", ARTIFACTS_TAB_ITEM),
    },
    { id: "prompt.new", title: "New prompt", section: "Prompts", icon: "plus", keywords: ["template", "library"], run: () => openLibrary("prompts", "new") },
    { id: "assistant.new", title: "New assistant", section: "Library", icon: "bot", keywords: ["preset", "persona"], run: () => openLibrary("assistants", "new") },
    { id: "project.new", title: "New project", section: "Library", icon: "folder", keywords: ["knowledge", "instructions"], run: () => openLibrary("projects", "new") },
    {
      id: "chat.newWithAssistant",
      title: "New chat with an assistant…",
      section: "Conversation",
      icon: "bot",
      keywords: ["assistant", "preset", "persona"],
      run: (_ctx, arg) => {
        if (arg) startChatWithAssistant(arg);
        else openLibrary("assistants");
      },
    },
  ];
}

/* ───────────────────────── per-template commands */

function ordered(prompts: Record<string, PromptTemplate>): PromptTemplate[] {
  return Object.values(prompts).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Only the fields that change a command definition (use counts and timestamps don't). */
function signature(list: PromptTemplate[]): string {
  return list.map((p) => [p.id, p.name, normalizeShortcut(p.shortcut), p.description ?? "", p.tags.join(","), p.body.slice(0, 200)].join("\u0001")).join("\u0002");
}

function promptCommand(p: PromptTemplate): CommandDef {
  return {
    id: promptCommandId(p.id),
    title: `Insert prompt: ${p.name}`,
    section: "Prompts",
    icon: "book",
    keywords: ["prompt", "template", ...p.tags, ...(p.shortcut ? [`/${normalizeShortcut(p.shortcut)}`] : [])],
    // listed in the palette's own Prompts section (P09), so not duplicated among commands
    hidden: true,
    run: async (ctx, arg) => {
      await insertPrompt(p.id, arg, ctx);
    },
  };
}

/**
 * Commands for a set of templates, oldest first. A template gets `slash` only when its shortcut is syntactically
 * valid, not reserved by another package, not already registered by another command and not claimed by an older
 * template. Pure apart from the `lookup` default.
 */
export function buildPromptCommands(prompts: PromptTemplate[], lookup: (name: string) => { id: string } | undefined = findSlash): CommandDef[] {
  const taken = new Set<string>();
  return prompts.map((p) => {
    const def = promptCommand(p);
    const n = normalizeShortcut(p.shortcut);
    if (n && isValidShortcutSyntax(n) && !RESERVED_SLASH_NAMES.has(n) && !taken.has(n)) {
      const owner = lookup(n);
      if (!owner || owner.id === def.id) {
        taken.add(n);
        def.slash = { name: n, hint: promptSummary(p, 80) || p.name };
      }
    }
    return def;
  });
}

let current: { sig: string; off: () => void } | null = null;

/** Re-registers the template commands when templates (not just their use counts) changed. */
export function syncPromptCommands(): void {
  const list = ordered(libraryStore.get().prompts);
  const sig = signature(list);
  if (current && current.sig === sig) return;
  // free our own slash names first so a template keeps its shortcut across edits
  current?.off();
  current = null;
  const defs = buildPromptCommands(list);
  const offs: (() => void)[] = [];
  try {
    offs.push(registerCommands(defs));
  } catch {
    // dev throws on a conflict; production logs and registers nothing. Either way, fall back below.
  }
  // a conflict appeared between the check and the registration: register the missing ones one by one
  for (const d of defs) {
    if (getCommand(d.id) === d) continue;
    try {
      offs.push(registerCommand(d));
    } catch {
      /* fall through to the slash-less variant */
    }
    if (getCommand(d.id)) continue;
    const rest = { ...d };
    delete rest.slash;
    try {
      offs.push(registerCommand(rest));
    } catch (e) {
      console.error("[library] couldn't register", d.id, e);
    }
  }
  current = { sig, off: () => offs.forEach((f) => f()) };
}

/** Keeps the template commands in sync with the library; returns the stop function. */
export function startPromptCommandSync(): () => void {
  let last = libraryStore.get().prompts;
  // first sync after the current task so packages registering in the same bootstrap tick claim their names first
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(() => {
    timer = null;
    syncPromptCommands();
  }, 0);
  const unsub = libraryStore.subscribe(() => {
    const next = libraryStore.get().prompts;
    if (next === last) return;
    last = next;
    if (!timer) syncPromptCommands();
  });
  return () => {
    if (timer) clearTimeout(timer);
    unsub();
    current?.off();
    current = null;
  };
}

/** test helper */
export function __resetPromptCommands(): void {
  current?.off();
  current = null;
}
