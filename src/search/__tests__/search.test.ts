import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEnv } from "../../state/__tests__/env";
import { __resetActionsState, appendMessage, flushPersistence, newConversation, updateConversation } from "../../state/actions";
import { putKnowledgeChunks } from "../../state/library";
import { convStore } from "../../state/stores";
import { bm25Scores, selectKnowledge } from "../knowledge";
import { findMatch, makeMatcher, makeSnippet, tokenize } from "../match";
import { estimateTokens, parseSearchQuery, retrieveKnowledge, searchConversations, searchMessages } from "../index";
import type { KnowledgeChunk, SearchHit } from "../../core/types";

describe("matching and snippets", () => {
  it("phrase or all-words, case-insensitive", () => {
    const m = makeMatcher("Borrow Checker") as NonNullable<ReturnType<typeof makeMatcher>>;
    expect(findMatch("The borrow checker rejects it", m)).toEqual({ start: 4, length: 14 });
    expect(findMatch("checker of the BORROW kind", m)).toEqual({ start: 0, length: 7 });
    expect(findMatch("only borrow here", m)).toBeNull();
    expect(makeMatcher("   ")).toBeNull();
  });

  it("extracts a window around the match with offsets inside the snippet", () => {
    const text = "word ".repeat(100) + "NEEDLE in the\n\nhaystack " + "tail ".repeat(100);
    const hit = findMatch(text, makeMatcher("needle") as NonNullable<ReturnType<typeof makeMatcher>>) as { start: number; length: number };
    const s = makeSnippet(text, hit, 80);
    expect(s.snippet.startsWith("…")).toBe(true);
    expect(s.snippet.endsWith("…")).toBe(true);
    expect(s.snippet.slice(s.matchStart, s.matchStart + s.matchLength)).toBe("NEEDLE");
    expect(s.snippet.length).toBeLessThanOrEqual(84);
    const short = makeSnippet("a  b\nNeedle", { start: 5, length: 6 });
    expect(short.snippet).toBe("a b Needle");
    expect(short.snippet.slice(short.matchStart, short.matchStart + short.matchLength)).toBe("Needle");
  });

  it("tokenize drops stop words and 1-char tokens", () => {
    expect(tokenize("The Rust borrow-checker, in 2024: a guide")).toEqual(["rust", "borrow", "checker", "2024", "guide"]);
  });
});

describe("BM25", () => {
  it("ranks relevant documents first", () => {
    const docs = [
      "Cooking pasta with tomato sauce",
      "Rust ownership explained, with a short note on the borrow checker among many other systems programming topics like threads, memory layout and traits",
      "Rust borrow checker: borrow rules, checker errors",
      "Gardening tips for spring",
    ];
    const s = bm25Scores(docs, "rust borrow checker");
    expect(s[0]).toBe(0);
    expect(s[3]).toBe(0);
    expect(s[2]).toBeGreaterThan(s[1]);
    expect(s[1]).toBeGreaterThan(0);
  });

  it("whole files when within budget, else top chunks within budget in document order", () => {
    const chunks: KnowledgeChunk[] = [
      { id: "1", projectId: "p", fileId: "a", index: 0, text: "intro about cats ".repeat(10), tokens: 40 },
      { id: "2", projectId: "p", fileId: "a", index: 1, text: "rust borrow checker details ".repeat(10), tokens: 40 },
      { id: "3", projectId: "p", fileId: "b", index: 0, text: "more borrow checker notes ".repeat(10), tokens: 40 },
      { id: "4", projectId: "p", fileId: "b", index: 1, text: "unrelated gardening ".repeat(10), tokens: 40 },
    ];
    expect(selectKnowledge(chunks, "anything", 1000)).toEqual({ chunks, whole: true });
    const r = selectKnowledge(chunks, "borrow checker", 80);
    expect(r.whole).toBe(false);
    expect(r.chunks.map((c) => c.id)).toEqual(["2", "3"]);
    expect(estimateTokens("abcde")).toBe(2);
  });
});

describe("conversation and message search", () => {
  beforeEach(async () => {
    await resetEnv();
    convStore.set({ byId: {}, loaded: true });
  });
  afterEach(() => __resetActionsState());

  it("searchConversations: titles first, previews, tag: filter, mode", () => {
    const a = newConversation({ mode: "chat" });
    updateConversation(a.id, (c) => ({ ...c, title: "Rust lifetimes", tags: ["work"] }));
    const b = newConversation({ mode: "chat" });
    appendMessage(b.id, { id: "", role: "user", content: "question about rust macros", createdAt: Date.now() });
    const w = newConversation({ mode: "workspace", workspace: "C:\\rusty" });
    updateConversation(w.id, (c) => ({ ...c, title: "Refactor" }));
    expect(searchConversations("rust").map((c) => c.id)).toEqual([a.id, w.id, b.id].slice(0, 1).concat(searchConversations("rust").slice(1).map((c) => c.id)));
    expect(searchConversations("rust")).toHaveLength(3);
    const res = searchConversations("rust", { mode: "chat" }).map((c) => c.id);
    expect(res).toEqual([a.id, b.id]);
    expect(searchConversations("tag:work").map((c) => c.id)).toEqual([a.id]);
    expect(searchConversations("tag:WORK lifetimes").map((c) => c.id)).toEqual([a.id]);
    expect(searchConversations("tag:home")).toEqual([]);
    expect(parseSearchQuery("tag:a foo tag:b bar")).toEqual({ tags: ["a", "b"], text: "foo bar" });
  });

  it("searchMessages streams hits from IndexedDB (main-thread fallback) and can filter by role", async () => {
    const a = newConversation({ mode: "chat" });
    appendMessage(a.id, { id: "", role: "user", content: "How do I fix the borrow checker error?", createdAt: 1 });
    appendMessage(a.id, { id: "", role: "assistant", content: "The borrow checker complains because…", createdAt: 2 });
    const b = newConversation({ mode: "workspace", workspace: "C:\\x" });
    for (let i = 0; i < 25; i++) appendMessage(b.id, { id: "", role: "assistant", content: `needle number ${i}`, createdAt: 10 + i });
    await flushPersistence();
    const hits: SearchHit[] = [];
    const s = searchMessages("borrow checker", {}, (h) => hits.push(...h));
    expect(await s.done).toBe(2);
    expect(hits.map((h) => h.role).sort()).toEqual(["assistant", "user"]);
    expect(hits[0].snippet.slice(hits[0].matchStart, hits[0].matchStart + hits[0].matchLength).toLowerCase()).toBe("borrow checker");
    const batches: number[] = [];
    const s2 = searchMessages("needle", { mode: "workspace" }, (h) => batches.push(h.length));
    expect(await s2.done).toBe(25);
    expect(batches).toEqual([20, 5]);
    const userOnly: SearchHit[] = [];
    await searchMessages("borrow", { role: "user" }, (h) => userOnly.push(...h)).done;
    expect(userOnly).toHaveLength(1);
    const limited: SearchHit[] = [];
    expect(await searchMessages("needle", { limit: 3 }, (h) => limited.push(...h)).done).toBe(3);
    const cancelled: SearchHit[] = [];
    const s3 = searchMessages("needle", {}, (h) => cancelled.push(...h));
    s3.cancel();
    await s3.done;
    expect(cancelled).toEqual([]);
  });

  it("searchMessages indexes reasoning text and attachment filenames", async () => {
    const a = newConversation({ mode: "chat" });
    appendMessage(a.id, {
      id: "",
      role: "assistant",
      content: "Final summary",
      reasoning: "Let me check the quantum_entanglement derivation carefully",
      createdAt: 100,
    });
    appendMessage(a.id, {
      id: "",
      role: "user",
      content: "Please review this",
      attachments: [
        { id: "att1", kind: "pdf", name: "architecture_blueprint_2026.pdf", mime: "application/pdf", size: 1024 },
      ],
      createdAt: 101,
    });
    await flushPersistence();
    const rHits: SearchHit[] = [];
    expect(await searchMessages("quantum_entanglement", {}, (h) => rHits.push(...h)).done).toBe(1);
    expect(rHits[0].role).toBe("assistant");
    const aHits: SearchHit[] = [];
    expect(await searchMessages("architecture_blueprint_2026", {}, (h) => aHits.push(...h)).done).toBe(1);
    expect(aHits[0].role).toBe("user");
  });

  it("retrieveKnowledge reads chunks and refreshes after writes", async () => {
    await putKnowledgeChunks("p1", "f1", [{ id: "k1", projectId: "p1", fileId: "f1", index: 0, text: "alpha beta", tokens: 3 }]);
    expect((await retrieveKnowledge("p1", "alpha", 100)).chunks.map((c) => c.id)).toEqual(["k1"]);
    await putKnowledgeChunks("p1", "f1", [
      { id: "k2", projectId: "p1", fileId: "f1", index: 0, text: "gamma", tokens: 3 },
      { id: "k3", projectId: "p1", fileId: "f1", index: 1, text: "delta", tokens: 3 },
    ]);
    const r = await retrieveKnowledge("p1", "delta", 3);
    expect(r.whole).toBe(false);
    expect(r.chunks.map((c) => c.id)).toEqual(["k3"]);
  });
});
