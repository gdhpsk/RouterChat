import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEnv } from "../../state/__tests__/env";
import type { Conversation, PromptTemplate } from "../../core/types";
import { convStore, libraryStore, settingsStore, uiStore } from "../../state/stores";
import { BUILTIN_ASSISTANTS } from "../../state/builtins";
import { __resetCommandsForTests, findSlash, getCommand, registerCommand, runCommand } from "../../ui/registry/commands";
import { getSettingsSearchEntries } from "../../ui/registry/settingsSections";
import { getSlot } from "../../ui/registry/slots";
import { __resetPromptCommands, buildPromptCommands, syncPromptCommands } from "../commands";
import { validateShortcut } from "../prompts";
import { applyAssistantToConversation, startChatWithAssistant } from "../actions";
import { registerLibrary } from "../register";

const tpl = (id: string, name: string, extra: Partial<PromptTemplate> = {}): PromptTemplate => ({ id, name, body: `Body of ${name}`, tags: [], createdAt: 0, updatedAt: 0, ...extra });

function setPrompts(list: PromptTemplate[]): void {
  libraryStore.set((s) => ({ ...s, prompts: Object.fromEntries(list.map((p) => [p.id, p])), loaded: true }));
}

beforeEach(async () => {
  await resetEnv();
  __resetPromptCommands();
  __resetCommandsForTests();
});

afterEach(() => {
  __resetPromptCommands();
  __resetCommandsForTests();
});

describe("prompt commands and shortcut collisions", () => {
  it("registers one command per template and a slash only for free shortcuts", () => {
    registerCommand({ id: "engine.review", title: "Review", section: "Conversation", run: () => {}, slash: { name: "review", hint: "Review" } });
    setPrompts([
      tpl("p1", "Commit message", { shortcut: "commit", createdAt: 1 }),
      tpl("p2", "Second commit", { shortcut: "Commit", createdAt: 2 }),
      tpl("p3", "My review", { shortcut: "review", createdAt: 3 }),
      tpl("p4", "Compact notes", { shortcut: "compact", createdAt: 4 }),
      tpl("p5", "Plain", { createdAt: 5 }),
    ]);
    syncPromptCommands();
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) expect(getCommand(`prompt.insert.${id}`)).toBeDefined();
    expect(findSlash("commit")?.id).toBe("prompt.insert.p1");
    expect(getCommand("prompt.insert.p2")?.slash).toBeUndefined();
    // already a command: skipped at registration, and rejected in the editor
    expect(findSlash("review")?.id).toBe("engine.review");
    expect(getCommand("prompt.insert.p3")?.slash).toBeUndefined();
    expect(validateShortcut("review", "p3")).toBe("/review is already a command");
    // reserved for another package even before it registers
    expect(getCommand("prompt.insert.p4")?.slash).toBeUndefined();
    expect(findSlash("compact")).toBeUndefined();
    expect(getCommand("prompt.insert.p1")?.section).toBe("Prompts");
  });

  it("follows edits and deletions, and keeps a template's own shortcut", () => {
    setPrompts([tpl("p1", "A", { shortcut: "alpha", createdAt: 1 }), tpl("p2", "B", { shortcut: "beta", createdAt: 2 })]);
    syncPromptCommands();
    expect(validateShortcut("alpha", "p1")).toBeNull();
    expect(validateShortcut("alpha", "p2")).toBe('/alpha is already used by the prompt "A"');
    // p1 gives up alpha, p2 takes it
    setPrompts([tpl("p1", "A", { createdAt: 1 }), tpl("p2", "B", { shortcut: "alpha", createdAt: 2 })]);
    syncPromptCommands();
    expect(findSlash("alpha")?.id).toBe("prompt.insert.p2");
    expect(findSlash("beta")).toBeUndefined();
    setPrompts([tpl("p2", "B", { shortcut: "alpha", createdAt: 2 })]);
    syncPromptCommands();
    expect(getCommand("prompt.insert.p1")).toBeUndefined();
    // use counts alone don't re-register
    const before = getCommand("prompt.insert.p2");
    setPrompts([tpl("p2", "B", { shortcut: "alpha", createdAt: 2, useCount: 3, lastUsedAt: 9 })]);
    syncPromptCommands();
    expect(getCommand("prompt.insert.p2")).toBe(before);
  });

  it("buildPromptCommands is pure over a lookup", () => {
    const defs = buildPromptCommands([tpl("x", "X", { shortcut: "taken" }), tpl("y", "Y", { shortcut: "free" })], (n) => (n === "taken" ? { id: "other" } : undefined));
    expect(defs.map((d) => d.slash?.name)).toEqual([undefined, "free"]);
  });

  it("inserting runs composer.insert with the body (slash argument fills the first variable) and counts the use", async () => {
    const conv = { id: "c1", mode: "chat", messageCount: 0 } as unknown as Conversation;
    convStore.set({ byId: { c1: conv }, loaded: true });
    uiStore.set((s) => ({ ...s, activeId: "c1" }));
    const got: { arg?: string; conv: string | null }[] = [];
    registerCommand({ id: "composer.insert", title: "Insert", section: "Composer", hidden: true, run: (ctx, arg) => void got.push({ arg, conv: ctx.activeConvId }) });
    setPrompts([tpl("p1", "Fix", { body: "Fix {{bug}} now", shortcut: "fix" })]);
    syncPromptCommands();
    expect(await runCommand("prompt.insert.p1")).toBe(true);
    expect(await runCommand("prompt.insert.p1", "the crash")).toBe(true);
    expect(got).toEqual([
      { arg: "Fix {{bug}} now", conv: "c1" },
      { arg: "Fix the crash now", conv: "c1" },
    ]);
    expect(libraryStore.get().prompts.p1.useCount).toBe(2);
  });
});

describe("registerLibrary", () => {
  it("registers slots, static commands and settings search entries", () => {
    libraryStore.set((s) => ({ ...s, assistants: Object.fromEntries(BUILTIN_ASSISTANTS.map((a) => [a.id, a])), prompts: { p1: tpl("p1", "Standup notes") }, loaded: true }));
    const off = registerLibrary();
    try {
      for (const id of ["library.open.assistants", "library.open.prompts", "library.open.projects", "library.open.memory", "library.open.artifacts", "prompt.new", "assistant.new", "project.new", "chat.newWithAssistant"]) {
        expect(getCommand(id), id).toBeDefined();
      }
      expect(getSlot("assistant-picker")).toBeDefined();
      expect(getSlot("prompt-picker")).toBeDefined();
      expect(getSlot("project-editor")).toBeDefined();
      const entries = getSettingsSearchEntries();
      expect(entries.map((e) => e.label)).toEqual(expect.arrayContaining(["Library ▸ Assistants", "Library ▸ Prompts", "Library ▸ Projects", "Library ▸ Memory", "Library ▸ Artifacts", "Standup notes"]));
      const prompt = entries.find((e) => e.label === "Standup notes")!;
      prompt.open();
      expect(uiStore.get().page).toEqual({ kind: "library", tab: "prompts", itemId: "p1" });
    } finally {
      off();
    }
    expect(getCommand("library.open.assistants")).toBeUndefined();
    expect(getSlot("assistant-picker")).toBeUndefined();
  });
});

describe("assistant actions", () => {
  it("New chat with… creates a chat bound to the assistant with an empty system prompt", () => {
    settingsStore.set((s) => ({ ...s, defaultSystemPrompt: "Default prompt" }));
    const a = { ...BUILTIN_ASSISTANTS[0], id: "custom", builtIn: undefined, model: "openai:gpt-4o", params: { enabled: { temperature: true }, values: { temperature: 0.1 }, extraBody: "" }, tools: { web: true } };
    libraryStore.set((s) => ({ ...s, assistants: { custom: a }, loaded: true }));
    uiStore.set((s) => ({ ...s, page: { kind: "library", tab: "assistants" } }));
    const c = startChatWithAssistant("custom")!;
    expect(c.assistantId).toBe("custom");
    expect(c.mode).toBe("chat");
    expect(c.systemPrompt).toBe("");
    expect(c.model).toBe("openai:gpt-4o");
    expect(c.params.values.temperature).toBe(0.1);
    expect(c.tools.web).toBe(true);
    expect(uiStore.get().page.kind).toBe("app");
  });

  it("the picker applies model/params only while the chat is empty", () => {
    const a = { ...BUILTIN_ASSISTANTS[0], id: "custom", builtIn: undefined, model: "openai:gpt-4o", params: { enabled: {}, values: { temperature: 0.2 }, extraBody: "" } };
    libraryStore.set((s) => ({ ...s, assistants: { custom: a }, loaded: true }));
    const base = startChatWithAssistant(BUILTIN_ASSISTANTS[1].id)!;
    const defaultModel = settingsStore.get().defaultModels.chat;
    expect(base.model).toBe(defaultModel);
    applyAssistantToConversation(base.id, "custom");
    let c = convStore.get().byId[base.id];
    expect(c.assistantId).toBe("custom");
    expect(c.model).toBe("openai:gpt-4o");
    expect(c.params.values.temperature).toBe(0.2);
    // back to no assistant: what the assistant set is reset to defaults
    applyAssistantToConversation(base.id, null);
    c = convStore.get().byId[base.id];
    expect(c.assistantId).toBeUndefined();
    expect(c.model).toBe(defaultModel);
    // not empty any more: only the assistant changes
    convStore.set((s) => ({ ...s, byId: { ...s.byId, [base.id]: { ...s.byId[base.id], messageCount: 2 } } }));
    applyAssistantToConversation(base.id, "custom");
    c = convStore.get().byId[base.id];
    expect(c.assistantId).toBe("custom");
    expect(c.model).toBe(defaultModel);
  });
});
