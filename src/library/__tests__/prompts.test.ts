import { describe, expect, it } from "vitest";
import type { PromptTemplate } from "../../core/types";
import { applySlashArgument, collectTags, filterPrompts, normalizeShortcut, promptMatchScore, shortcutTakenByPrompt, validateShortcut, type SlashLookup } from "../prompts";

const tpl = (id: string, name: string, extra: Partial<PromptTemplate> = {}): PromptTemplate => ({ id, name, body: `Body of ${name}`, tags: [], createdAt: 0, updatedAt: 0, ...extra });

const prompts = [
  tpl("1", "Commit message", { tags: ["git", "Dev"], body: "Write a commit for {{diff}}", lastUsedAt: 5, useCount: 2 }),
  tpl("2", "Translate", { tags: ["writing"], description: "Into any language", lastUsedAt: 9, useCount: 1 }),
  tpl("3", "Code review", { tags: ["dev"], body: "Review the following code carefully", useCount: 7 }),
  tpl("4", "Meeting notes", { tags: [], body: "Summarise this meeting transcript" }),
];

describe("prompt tag filtering", () => {
  it("filters by tag case-insensitively", () => {
    expect(filterPrompts(prompts, { tag: "dev" }).map((p) => p.id).sort()).toEqual(["1", "3"]);
    expect(filterPrompts(prompts, { tag: "DEV" }).map((p) => p.id).sort()).toEqual(["1", "3"]);
    expect(filterPrompts(prompts, { tag: "#git" }).map((p) => p.id)).toEqual([]);
    expect(filterPrompts(prompts, { tag: "git" }).map((p) => p.id)).toEqual(["1"]);
    expect(filterPrompts(prompts, { tag: "nope" })).toEqual([]);
    expect(filterPrompts(prompts, { tag: null })).toHaveLength(4);
  });

  it("combines tag and query", () => {
    expect(filterPrompts(prompts, { tag: "dev", query: "review" }).map((p) => p.id)).toEqual(["3"]);
    expect(filterPrompts(prompts, { tag: "writing", query: "review" })).toEqual([]);
  });

  it("collects tags with counts (case-insensitive, first spelling wins)", () => {
    expect(collectTags(prompts)).toEqual([
      { tag: "Dev", count: 2 },
      { tag: "git", count: 1 },
      { tag: "writing", count: 1 },
    ]);
  });
});

describe("prompt search and sort", () => {
  it("requires every term and ranks name hits first", () => {
    expect(filterPrompts(prompts, { query: "meeting" }).map((p) => p.id)).toEqual(["4"]);
    expect(filterPrompts(prompts, { query: "code" }).map((p) => p.id)).toEqual(["3"]);
    expect(filterPrompts(prompts, { query: "review code" }).map((p) => p.id)).toEqual(["3"]);
    expect(filterPrompts(prompts, { query: "language" }).map((p) => p.id)).toEqual(["2"]);
    expect(promptMatchScore(prompts[0], "commit")! > promptMatchScore(prompts[0], "diff")!).toBe(true);
  });

  it("sorts by recent use, name or use count", () => {
    expect(filterPrompts(prompts, { sort: "recent" }).map((p) => p.id)).toEqual(["2", "1", "3", "4"]);
    expect(filterPrompts(prompts, { sort: "name" }).map((p) => p.name)).toEqual(["Code review", "Commit message", "Meeting notes", "Translate"]);
    expect(filterPrompts(prompts, { sort: "used" }).map((p) => p.id)).toEqual(["3", "1", "2", "4"]);
  });

  it("matches shortcuts", () => {
    const withShortcut = [tpl("s", "Something", { shortcut: "fixit" })];
    expect(filterPrompts(withShortcut, { query: "/fix" }).map((p) => p.id)).toEqual(["s"]);
  });
});

describe("shortcut collision rejection", () => {
  const registry: Record<string, { id: string; title: string }> = {
    review: { id: "engine.review", title: "Review" },
    model: { id: "model.switch", title: "Switch model" },
    commit: { id: "prompt.insert.p1", title: "Insert prompt: Commit message" },
  };
  const lookup: SlashLookup = (name) => registry[name];

  it("rejects names owned by other commands", () => {
    expect(validateShortcut("review", null, lookup)).toBe("/review is already a command");
    expect(validateShortcut("/Model", "p9", lookup)).toBe("/model is already a command");
  });

  it("rejects reserved names even before their owner registers", () => {
    expect(validateShortcut("compact", null, () => undefined)).toBe("/compact is already a command");
    expect(validateShortcut("params", "p2", () => undefined)).toBe("/params is already a command");
  });

  it("names the prompt that already uses a shortcut, but accepts a template's own", () => {
    expect(validateShortcut("commit", "p2", lookup)).toBe('/commit is already used by the prompt "Commit message"');
    expect(validateShortcut("commit", "p1", lookup)).toBeNull();
  });

  it("accepts free names and empty shortcuts; rejects bad syntax", () => {
    expect(validateShortcut("standup", null, lookup)).toBeNull();
    expect(validateShortcut("", null, lookup)).toBeNull();
    expect(validateShortcut("  ", null, lookup)).toBeNull();
    expect(validateShortcut("two words", null, lookup)).toMatch(/one word/);
    expect(validateShortcut("-dash", null, lookup)).toMatch(/start with a letter or digit/);
    expect(validateShortcut("a!", null, lookup)).toMatch(/letters, digits/);
    expect(validateShortcut("x".repeat(40), null, lookup)).toMatch(/under 32/);
  });

  it("detects duplicates among templates without the registry", () => {
    const list = [tpl("a", "A", { shortcut: "Std" }), tpl("b", "B")];
    expect(shortcutTakenByPrompt("/std", "b", list)?.id).toBe("a");
    expect(shortcutTakenByPrompt("std", "a", list)).toBeUndefined();
    expect(normalizeShortcut(" /Std ")).toBe("std");
  });
});

describe("applySlashArgument", () => {
  it("fills the first non-built-in variable everywhere", () => {
    expect(applySlashArgument("{{clipboard}} Fix {{bug}} then test {{bug:x}} in {{lang|ts|rs}}", "login crash")).toBe("{{clipboard}} Fix login crash then test login crash in {{lang|ts|rs}}");
  });
  it("appends to templates without variables", () => {
    expect(applySlashArgument("Summarise this:  ", "the text")).toBe("Summarise this:\n\nthe text");
    expect(applySlashArgument("Body", "  ")).toBe("Body");
  });
});
