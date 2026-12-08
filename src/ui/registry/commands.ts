/**
 * Command registry (§4.6.2). Plain functions usable from non-UI code (the engine registers its slash
 * commands with registerCommand); `useCommands` is the only hook.
 */
import { useSyncExternalStore } from "react";
import type { IconName } from "../icons";
import { normalizeAcceleratorString } from "./accelerator";
import { toast } from "./toastStore";

export interface CommandContext {
  activeConvId: string | null;
  view: "chat" | "workspace";
  /** where keyboard focus is */
  focus: "composer" | "composer-empty" | "messages" | "attention" | "input" | "other";
  /** active conversation is running */
  running: boolean;
  /** active conversation has a pending approval */
  hasApproval: boolean;
  /** who triggered it; "remote" = a phone via the bridge */
  source: "desktop" | "remote";
}

export interface CommandDef {
  id: string;
  title: string;
  section: "General" | "Conversation" | "Composer" | "Models" | "Workspace" | "View" | "Settings" | "Library" | "Remote" | "Prompts" | "Developer";
  icon?: IconName;
  keywords?: string[];
  /** default accelerator(s), e.g. "Ctrl+Shift+N" or ["Ctrl+L", "/"]; user overrides from settings.keybindings */
  keys?: string | string[];
  /** keybinding fires even when focus is in an editable element (default: true for Ctrl/Alt combos except Ctrl+Alt, false otherwise) */
  allowInInput?: boolean;
  /** binding is global and owned elsewhere (desktop.quickAsk): shown in Settings ▸ Keyboard but skipped by the keymap and conflict detection */
  external?: boolean;
  /** hide from palette */
  hidden?: boolean;
  when?: (ctx: CommandContext) => boolean;
  run: (ctx: CommandContext, arg?: string) => void | Promise<void>;
  /** expose as a slash command */
  slash?: { name: string; hint: string; args?: string; remoteSafe?: boolean; modes?: ("chat" | "workspace")[] };
}

const commands = new Map<string, CommandDef>();
/** normalised slash name → command id */
const slashIndex = new Map<string, string>();
const listeners = new Set<() => void>();
let snapshot: CommandDef[] = [];

function emit(): void {
  snapshot = [...commands.values()];
  for (const l of [...listeners]) l();
}

export function subscribeCommands(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

/** "/Compact" → "compact" */
export function normalizeSlashName(name: string): string {
  return name.trim().replace(/^\//, "").toLowerCase();
}

const isDev = (): boolean => {
  try {
    return !!import.meta.env?.DEV;
  } catch {
    return false;
  }
};

function validate(def: CommandDef, pendingIds: Set<string>, pendingSlash: Set<string>): string | null {
  if (!def.id) return "command id is empty";
  if (commands.has(def.id) || pendingIds.has(def.id)) return `command "${def.id}" is already registered`;
  if (def.slash) {
    const n = normalizeSlashName(def.slash.name);
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]*$/u.test(n)) return `invalid slash name "/${def.slash.name}" for "${def.id}"`;
    if (slashIndex.has(n) || pendingSlash.has(n)) return `slash command "/${n}" is already registered (by "${slashIndex.get(n) ?? def.id}")`;
  }
  return null;
}

function reject(msg: string): void {
  if (isDev()) throw new Error(msg);
  console.error(`[commands] ${msg}`);
}

function insert(def: CommandDef): void {
  commands.set(def.id, def);
  if (def.slash) slashIndex.set(normalizeSlashName(def.slash.name), def.id);
}

function removeById(id: string, def: CommandDef): boolean {
  if (commands.get(id) !== def) return false;
  commands.delete(id);
  if (def.slash) {
    const n = normalizeSlashName(def.slash.name);
    if (slashIndex.get(n) === id) slashIndex.delete(n);
  }
  return true;
}

/** Throws in dev if the id or slash name is already registered (logs and skips in production). */
export function registerCommand(def: CommandDef): () => void {
  const err = validate(def, new Set(), new Set());
  if (err) {
    reject(err);
    return () => {};
  }
  insert(def);
  emit();
  return () => {
    if (removeById(def.id, def)) emit();
  };
}

/** All-or-nothing: if any definition conflicts, none is registered. */
export function registerCommands(defs: CommandDef[]): () => void {
  const ids = new Set<string>();
  const slashes = new Set<string>();
  for (const d of defs) {
    const err = validate(d, ids, slashes);
    if (err) {
      reject(err);
      return () => {};
    }
    ids.add(d.id);
    if (d.slash) slashes.add(normalizeSlashName(d.slash.name));
  }
  for (const d of defs) insert(d);
  emit();
  return () => {
    let changed = false;
    for (const d of defs) changed = removeById(d.id, d) || changed;
    if (changed) emit();
  };
}

export function getCommands(): CommandDef[] {
  return snapshot;
}

export function getCommand(id: string): CommandDef | undefined {
  return commands.get(id);
}

/** re-renders on registry change */
export function useCommands(): CommandDef[] {
  return useSyncExternalStore(subscribeCommands, getCommands, getCommands);
}

export function findSlash(name: string): CommandDef | undefined {
  const id = slashIndex.get(normalizeSlashName(name));
  return id ? commands.get(id) : undefined;
}

/** "/compact focus on tests" → { name: "compact", arg: "focus on tests" }; null when not a slash command shape. */
export function parseSlash(text: string): { name: string; arg: string } | null {
  const m = /^\s*\/([\p{L}\p{N}][\p{L}\p{N}_.-]*)(?:\s+([\s\S]*))?$/u.exec(text);
  if (!m) return null;
  return { name: m[1].toLowerCase(), arg: (m[2] ?? "").trim() };
}

// ── context

let contextProvider: (() => Omit<CommandContext, "source">) | null = null;

/** P09 sets it; source defaults to "desktop". */
export function setCommandContextProvider(fn: () => Omit<CommandContext, "source">): void {
  contextProvider = fn;
}

/** Classify the focused element via data-rc-focus / data-empty attributes (§4.6.2). */
export function classifyFocus(el: Element | null): CommandContext["focus"] {
  if (!el || (typeof document !== "undefined" && el === document.body)) return "other";
  const marked = el.closest?.("[data-rc-focus]");
  if (marked) {
    const kind = marked.getAttribute("data-rc-focus");
    if (kind === "composer") {
      const empty = (el.getAttribute("data-empty") ?? marked.getAttribute("data-empty")) === "true";
      return empty ? "composer-empty" : "composer";
    }
    if (kind === "messages" || kind === "attention") return kind;
  }
  if (isEditable(el)) return "input";
  return "other";
}

export function isEditable(el: Element | null): boolean {
  if (!el) return false;
  const tag = el.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag === "INPUT") {
    const type = ((el as HTMLInputElement).type || "text").toLowerCase();
    return !["button", "checkbox", "radio", "range", "submit", "reset", "color", "file", "image"].includes(type);
  }
  return (el as HTMLElement).isContentEditable === true;
}

export function getCommandContext(): CommandContext {
  if (contextProvider) return { ...contextProvider(), source: "desktop" };
  const active = typeof document !== "undefined" ? document.activeElement : null;
  return { activeConvId: null, view: "chat", focus: classifyFocus(active), running: false, hasApproval: false, source: "desktop" };
}

/**
 * ctx overrides are merged over getCommandContext(); when ctx.source === "remote" a command without
 * slash.remoteSafe is refused (returns false). Returns false when the id is unknown, `when` fails,
 * it was refused, or `run` threw.
 */
export async function runCommand(id: string, arg?: string, ctx?: Partial<CommandContext>): Promise<boolean> {
  const def = commands.get(id);
  if (!def) return false;
  const full: CommandContext = { ...getCommandContext(), ...(ctx ?? {}) };
  if (full.source === "remote" && !def.slash?.remoteSafe) return false;
  if (def.when && !def.when(full)) return false;
  try {
    await def.run(full, arg);
    return true;
  } catch (e) {
    console.error(`[commands] "${id}" failed`, e);
    if (full.source === "desktop") toast.show({ text: `${def.title} failed: ${e instanceof Error ? e.message : String(e)}`, tone: "danger" });
    return false;
  }
}

/** default keys of a command, canonicalised */
export function defaultKeys(def: CommandDef): string[] {
  const raw = def.keys === undefined ? [] : Array.isArray(def.keys) ? def.keys : [def.keys];
  const out: string[] = [];
  for (const k of raw) {
    const n = normalizeAcceleratorString(k);
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

/** test helper: drop every registration */
export function __resetCommandsForTests(): void {
  commands.clear();
  slashIndex.clear();
  contextProvider = null;
  emit();
}
