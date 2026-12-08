import { describe, expect, it } from "vitest";
import { fuzzyFilter, fuzzyMatch, fuzzyScore } from "../fuzzy";

describe("fuzzyScore", () => {
  it("returns null when the query is not a subsequence", () => {
    expect(fuzzyScore("xyz", "New chat")).toBeNull();
    expect(fuzzyScore("chatz", "New chat")).toBeNull();
  });

  it("matches everything with an empty query", () => {
    expect(fuzzyScore("", "anything")).toBe(0);
    expect(fuzzyScore("   ", "anything")).toBe(0);
  });

  it("is case-insensitive and ignores whitespace in the query", () => {
    expect(fuzzyScore("NEW", "new chat")).not.toBeNull();
    expect(fuzzyScore("new chat", "New chat")).not.toBeNull();
  });

  it("prefers word starts over mid-word matches", () => {
    const wordStart = fuzzyScore("nc", "New chat")!;
    const midWord = fuzzyScore("nc", "announce")!;
    expect(wordStart).toBeGreaterThan(midWord);
  });

  it("prefers consecutive characters", () => {
    const consecutive = fuzzyScore("chat", "chat settings")!;
    const scattered = fuzzyScore("chat", "c-h-a-t settings")!;
    expect(consecutive).toBeGreaterThan(scattered);
  });

  it("ranks exact and prefix matches first", () => {
    const exact = fuzzyScore("settings", "Settings")!;
    const prefix = fuzzyScore("settings", "Settings: Providers")!;
    const inner = fuzzyScore("settings", "Open settings folder")!;
    expect(exact).toBeGreaterThan(prefix);
    expect(prefix).toBeGreaterThan(inner);
  });

  it("treats camelCase and dotted ids as word boundaries", () => {
    const camel = fuzzyScore("nc", "app.newChat")!;
    const flat = fuzzyScore("nc", "appnewxxchat")!;
    expect(camel).toBeGreaterThan(flat);
  });

  it("finds the best alignment, not the first greedy one", () => {
    // greedy would take the first "t" in "toggle"; the best match uses the word start of "terminal"
    const m = fuzzyMatch("te", "toggle terminal")!;
    expect(m.positions).toEqual([7, 8]);
  });

  it("handles long texts with the greedy fallback", () => {
    const long = `${"x".repeat(600)} Needle in haystack`;
    expect(fuzzyScore("nih", long)).not.toBeNull();
    expect(fuzzyScore("zzz", long)).toBeNull();
  });
});

describe("fuzzyMatch positions", () => {
  it("returns ascending matched indices", () => {
    const m = fuzzyMatch("tgi", "Toggle inspector")!;
    expect(m.positions.length).toBe(3);
    for (let i = 1; i < m.positions.length; i++) expect(m.positions[i]).toBeGreaterThan(m.positions[i - 1]);
    expect("Toggle inspector"[m.positions[0]].toLowerCase()).toBe("t");
  });
});

describe("fuzzyFilter", () => {
  it("filters and sorts by score, stable for ties", () => {
    const items = ["Open folder", "New chat", "New incognito chat", "Settings"];
    const out = fuzzyFilter(items, "new", (s) => s);
    expect(out).toEqual(["New chat", "New incognito chat"]);
  });
});
