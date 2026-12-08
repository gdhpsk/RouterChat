import { describe, expect, it } from "vitest";
import { buildChunks, chunkText, knowledgeFit, splitLong, tokenCount } from "../chunk";

const para = (words: number, seed = "word") => Array.from({ length: words }, (_, i) => `${seed}${i % 7}`).join(" ") + ".";

describe("chunkText", () => {
  it("returns nothing for empty or whitespace input", () => {
    expect(chunkText("")).toEqual([]);
    expect(chunkText("  \n\n \r\n")).toEqual([]);
  });

  it("keeps a small document in one chunk with its heading", () => {
    const r = chunkText("# Guide\n\nHello there.\n\nSecond paragraph.");
    expect(r).toHaveLength(1);
    expect(r[0].heading).toBe("Guide");
    expect(r[0].text).toContain("# Guide");
    expect(r[0].text).toContain("Second paragraph.");
    expect(r[0].tokens).toBe(tokenCount(r[0].text));
  });

  it("starts new chunks at headings once a chunk is big enough, with the heading path", () => {
    const body = para(260); // ~ 1,500 chars ≈ 380 tokens, above the 200-token minimum
    const text = `# Manual\n\n${body}\n\n## Install\n\n${body}\n\n### Windows\n\n${body}\n\n## Usage\n\n${body}`;
    const r = chunkText(text);
    expect(r.map((c) => c.heading)).toEqual(["Manual", "Manual › Install", "Manual › Install › Windows", "Manual › Usage"]);
    expect(r[1].text.startsWith("## Install")).toBe(true);
    expect(r[3].text.startsWith("## Usage")).toBe(true);
  });

  it("merges tiny sections instead of creating tiny chunks", () => {
    const text = ["# A", "one", "# B", "two", "# C", "three", "# D", "four"].join("\n\n");
    const r = chunkText(text);
    expect(r).toHaveLength(1);
    expect(r[0].heading).toBe("A");
    expect(r[0].text).toContain("# D");
  });

  it("respects the size bounds for long text (every chunk ≤ max, none empty)", () => {
    const paragraphs = Array.from({ length: 120 }, (_, i) => para(40 + (i % 30), `p${i}w`));
    const text = paragraphs.join("\n\n");
    const r = chunkText(text);
    expect(r.length).toBeGreaterThan(5);
    for (const c of r) {
      expect(c.text.trim().length).toBeGreaterThan(0);
      expect(c.tokens).toBeLessThanOrEqual(1000);
    }
    // packed close to the 800-token target (all but the last)
    for (const c of r.slice(0, -1)) expect(c.tokens).toBeGreaterThan(500);
    // nothing lost
    const joined = r.map((c) => c.text).join("\n\n");
    for (const p of paragraphs) expect(joined).toContain(p);
  });

  it("splits a single huge paragraph, line or word run", () => {
    const huge = para(3000); // ~ 18k chars
    const r = chunkText(huge);
    expect(r.length).toBeGreaterThan(3);
    for (const c of r) expect(c.tokens).toBeLessThanOrEqual(1000);
    const noSpaces = "x".repeat(20_000);
    const r2 = chunkText(noSpaces);
    expect(r2.map((c) => c.text).join("")).toBe(noSpaces);
    for (const c of r2) expect(c.tokens).toBeLessThanOrEqual(1000);
  });

  it("honours custom bounds", () => {
    const text = Array.from({ length: 40 }, () => para(30)).join("\n\n");
    const r = chunkText(text, { targetTokens: 100, maxTokens: 120 });
    expect(r.length).toBeGreaterThan(10);
    for (const c of r) expect(c.tokens).toBeLessThanOrEqual(120);
  });

  it("does not treat # inside fenced code as headings", () => {
    const text = "# Real\n\nIntro.\n\n```bash\n# not a heading\necho hi\n\n# still code\n```\n\nAfter.";
    const r = chunkText(text);
    expect(r).toHaveLength(1);
    expect(r[0].heading).toBe("Real");
    expect(r[0].text).toContain("# not a heading\necho hi\n\n# still code");
  });

  it("recognises setext headings", () => {
    const body = para(260);
    const r = chunkText(`Title\n=====\n\n${body}\n\nPart two\n--------\n\n${body}`);
    expect(r.map((c) => c.heading)).toEqual(["Title", "Title › Part two"]);
  });

  it("labels extracted PDF pages when there are no Markdown headings", () => {
    const body = para(700); // ~ 4,200 chars, more than one chunk per page
    const text = `--- Page 1 of 2 ---\n${body}\n--- Page 2 of 2 ---\n${body}`;
    const r = chunkText(text);
    expect(r[0].heading).toBe("Page 1");
    expect(r[r.length - 1].heading).toBe("Page 2");
    expect(r.every((c) => !c.text.includes("--- Page"))).toBe(true);
  });

  it("normalises CRLF", () => {
    const r = chunkText("# A\r\n\r\nline one\r\nline two");
    expect(r[0].text).toBe("# A\n\nline one\nline two");
  });
});

describe("splitLong", () => {
  it("prefers line and sentence boundaries", () => {
    const s = "First sentence here. Second sentence here. Third one.";
    const parts = splitLong(s, 25);
    expect(parts.every((p) => p.length <= 25)).toBe(true);
    expect(parts[0]).toBe("First sentence here.");
  });
});

describe("buildChunks", () => {
  it("creates stored chunks with ids, indexes and owners", () => {
    const c = buildChunks("p1", "f1", `# H\n\n${para(1200)}`);
    expect(c.length).toBeGreaterThan(1);
    c.forEach((x, i) => {
      expect(x.id).toBe(`f1:${i}`);
      expect(x.index).toBe(i);
      expect(x.projectId).toBe("p1");
      expect(x.fileId).toBe("f1");
    });
    expect(c[0].heading).toBe("H");
  });
});

describe("knowledgeFit", () => {
  it("chooses whole files within 30 % of the context, else retrieval", () => {
    expect(knowledgeFit(0, 100_000).mode).toBe("empty");
    expect(knowledgeFit(500, undefined).mode).toBe("unknown");
    expect(knowledgeFit(30_000, 100_000)).toEqual({ mode: "whole", wholeBudget: 30_000, retrievalBudget: 15_000 });
    expect(knowledgeFit(30_001, 100_000).mode).toBe("retrieval");
  });
});
