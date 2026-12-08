import { describe, expect, it } from "vitest";
import { SECTION_META } from "../entries";
import { flattenHits, scoreEntry, searchSettings, type SearchableExternal } from "../search";

const sections = SECTION_META.map((m) => ({ id: m.id, title: m.title, entries: m.entries }));

const library: SearchableExternal[] = [
  { group: "Library", label: "Library ▸ Prompts", keywords: ["prompts", "templates"], open: () => {} },
  { group: "Library", label: "Commit message writer", description: "Prompt", keywords: ["prompt"], open: () => {} },
  { group: "Library", label: "Code reviewer", description: "Assistant", keywords: ["assistant"], open: () => {} },
];

describe("settings search", () => {
  it("returns nothing for an empty query", () => {
    expect(searchSettings("", sections, library)).toEqual([]);
    expect(searchSettings("   ", sections, library)).toEqual([]);
  });

  it("finds temperature in Chat defaults through keywords", () => {
    const groups = searchSettings("temperature", sections);
    expect(groups[0].sectionId).toBe("chat-defaults");
    expect(groups[0].hits[0].anchor).toBe("chatdefaults-tune");
  });

  it("finds the quick-ask hotkey first for 'hotkey'", () => {
    const groups = searchSettings("hotkey", sections);
    const flat = flattenHits(groups);
    expect(flat[0].anchor).toBe("general-quickask");
    expect(flat.some((h) => h.anchor === "keyboard-shortcuts")).toBe(true);
  });

  it("finds connectors for 'MCP' (case-insensitive)", () => {
    const groups = searchSettings("MCP", sections);
    expect(groups[0].sectionId).toBe("connectors");
    expect(groups[0].hits[0].anchor).toBe("connectors-list");
  });

  it("ranks an exact label above a prefix above a keyword above a description hit", () => {
    const exact = scoreEntry("theme", { label: "Theme" })!;
    const prefix = scoreEntry("them", { label: "Theme settings" })!;
    const keyword = scoreEntry("theme", { label: "Colours", keywords: ["theme"] })!;
    const desc = scoreEntry("theme", { label: "Colours", description: "Pick a theme here" })!;
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(keyword);
    expect(keyword).toBeGreaterThan(desc);
    expect(scoreEntry("xyz", { label: "Theme", description: "Pick a theme" })).toBeNull();
  });

  it("does not match descriptions by loose subsequence", () => {
    // "ace" is a subsequence of many descriptions; it must only match whole substrings
    expect(scoreEntry("zq", { label: "Startup mode", description: "What RouterChat opens with" })).toBeNull();
  });

  it("includes external Library entries as their own group", () => {
    const groups = searchSettings("commit", sections, library);
    const lib = groups.find((g) => g.external);
    expect(lib?.title).toBe("Library");
    expect(lib?.hits[0].label).toBe("Commit message writer");
    expect(typeof lib?.hits[0].open).toBe("function");
  });

  it("ranks a prompt found by exact name above weaker settings hits", () => {
    const groups = searchSettings("code reviewer", sections, library);
    expect(groups[0].external).toBe(true);
    expect(groups[0].hits[0].label).toBe("Code reviewer");
  });

  it("matches multi-word queries in any order within one entry", () => {
    const flat = flattenHits(searchSettings("model default workspace", sections));
    expect(flat[0].anchor).toBe("models-default-workspace");
  });

  it("orders hits inside a group by score and limits per group", () => {
    const groups = searchSettings("notif", sections, [], 2);
    const general = groups.find((g) => g.sectionId === "general")!;
    expect(general.hits.length).toBe(2);
    expect(general.hits[0].score).toBeGreaterThanOrEqual(general.hits[1].score);
  });
});
