/**
 * Tests for all 9 OpenRouter modality renderers in src/chat:
 * - cosineSimilarity pure math
 * - DecisionCard (score + expandable distribution, noul gauge & tones, choice ranked bars)
 * - EmbeddingCard (dimensions, vector rows, L2 norm, sparkline, pairwise cosine similarity & N×N matrix)
 * - RerankCard (query snippet, ranked documents, orig indices, relevance bars, long-doc clamp toggle)
 * - AudioBlock, VideoBlock, and UserVideoAttachment (<audio controls>, <video controls>, transcript dedup, download)
 * - AssistantMessage & UserMessage integration (persisted + live streaming + empty content)
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type {
  Attachment,
  ChatMessage,
  Conversation,
  DecisionResult,
  EmbeddingResult,
  GeneratedAudio,
  GeneratedVideo,
  RerankResult,
} from "../../core/types";
import { convStore, msgStore, runStore, uiStore } from "../../state/stores";
import { __resetStream, streamStore } from "../../state/stream";
import { AssistantMessage, loadDecisionCard, loadModalityCards } from "../rows/AssistantMessage";
import { DecisionCard, formatDecisionKey } from "../rows/DecisionCard";
import { AudioBlock, UserVideoAttachment, VideoBlock } from "../rows/MediaBlocks";
import { cosineSimilarity, EmbeddingCard, RerankCard } from "../rows/ModalityCards";
import { UserMessage } from "../rows/UserMessage";

const realError = console.error;
beforeAll(() => {
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("useLayoutEffect does nothing on the server")) return;
    realError(...args);
  };
});
afterAll(() => {
  console.error = realError;
});
afterEach(() => {
  __resetStream();
});

function seedConv(messages: Omit<ChatMessage, "convId" | "seq">[]): Conversation {
  const id = "conv-modalities";
  const byId: Record<string, ChatMessage> = {};
  messages.forEach((m, i) => {
    byId[m.id] = { ...m, convId: id, seq: i + 1 };
  });
  const conv: Conversation = {
    id,
    title: "Modalities",
    titleSource: "user",
    mode: "chat",
    model: "openrouter:openai/gpt-5",
    systemPrompt: "",
    params: { enabled: {}, values: {}, extraBody: "" },
    tools: { web: false, connectors: [], computer: false },
    createdAt: 1000,
    updatedAt: 1000,
    currentLeafId: messages[messages.length - 1]?.id ?? null,
    messageCount: messages.length,
    nextSeq: messages.length + 1,
    preview: "",
    totalCost: 0,
    totalTokens: 0,
    lastContextTokens: 0,
  };
  convStore.set({ byId: { [id]: conv }, loaded: true });
  msgStore.set({ byConv: { [id]: { byId, status: "ready" } } });
  runStore.set({ runs: {}, approvals: {}, queued: {} });
  uiStore.set((s) => ({ ...s, activeId: id, view: "chat" }));
  return conv;
}

/* ───────────────────────── cosineSimilarity */

describe("cosineSimilarity", () => {
  it("computes 1 for identical/collinear, 0 for orthogonal, -1 for opposite vectors", () => {
    expect(cosineSimilarity([1, 2, 3], [1, 2, 3])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 6);
    expect(cosineSimilarity([1, 0, 0], [0, 1, 0])).toBeCloseTo(0, 6);
    expect(cosineSimilarity([3, -4], [-3, 4])).toBeCloseTo(-1, 6);
    expect(cosineSimilarity([1, 1], [1, 0])).toBeCloseTo(Math.SQRT1_2, 6);
  });

  it("handles zero vectors, empty vectors, and mismatched lengths safely", () => {
    expect(cosineSimilarity([0, 0, 0], [1, 2, 3])).toBe(0);
    expect(cosineSimilarity([1, 2, 3], [0, 0, 0])).toBe(0);
    expect(cosineSimilarity([], [])).toBe(0);
    expect(cosineSimilarity([1, 2], [1, 2, 3])).toBe(0);
  });
});

/* ───────────────────────── DecisionCard */

describe("DecisionCard", () => {
  it("formats decision keys cleanly", () => {
    expect(formatDecisionKey("overall_quality")).toBe("Overall quality");
    expect(formatDecisionKey("passesCheck")).toBe("Passes check");
    expect(formatDecisionKey("safety-rating")).toBe("Safety rating");
  });

  it("renders score (bar + expandable distribution), noul (gauge + tones), and choice (ranked bars)", () => {
    const decision: DecisionResult = {
      id: "dec-1",
      model: "openrouter/decisions-v1",
      provider: "OpenRouter",
      questions: {
        overall_quality: {
          type: "score",
          instructions: "Rate the response quality.",
          criteria: ["Poor", "Fair", "Good", "Great", "Excellent"],
        },
        passes_policy: {
          type: "noul",
          instructions: "Does the content comply with policy?",
        },
        borderline_check: {
          type: "noul",
          instructions: "Is the tone formal?",
        },
        risk_flag: {
          type: "noul",
          instructions: "Is it safe to auto-publish?",
        },
        recommended_action: {
          type: "choice",
          instructions: "Pick the next workflow step.",
          criteria: {
            approve: "Publish immediately",
            revise: "Send back for edits",
            reject: "Discard submission",
          },
        },
      },
      answers: {
        overall_quality: {
          type: "score",
          score: 4,
          legend: { "1": "Poor", "2": "Fair", "3": "Okay", "4": "Good", "5": "Excellent" },
          probabilities: { "5": 0.12, "1": 0.01, "4": 0.742, "2": 0.028, "3": 0.1 },
          confidence: 0.92,
        },
        passes_policy: { type: "noul", noul: 0.86, confidence: 0.95 },
        borderline_check: { type: "noul", noul: 0.55 },
        risk_flag: { type: "noul", noul: 0.22 },
        recommended_action: {
          type: "choice",
          choice: "approve",
          probabilities: { revise: 0.18, approve: 0.79, reject: 0.03 },
          confidence: 0.88,
        },
      },
    };

    const html = renderToStaticMarkup(<DecisionCard decision={decision} />);

    // Header
    expect(html).toContain("Decision Evaluation");
    expect(html).toContain("decisions-v1");
    expect(html).toContain("OpenRouter");
    expect(html).toContain("5 questions");
    expect(html).toContain("Copy JSON");

    // Score section
    expect(html).toContain("Overall quality");
    expect(html).toContain("Rate the response quality.");
    expect(html).toContain("4 / 5");
    expect(html).toContain("Good");
    expect(html).toContain("92% conf");
    expect(html).toContain("Probability distribution (5 levels)");
    expect(html).toContain("74.2%");
    // Probabilities sorted numerically 1..5
    expect(html.indexOf(">1<")).toBeLessThan(html.indexOf(">2<"));
    expect(html.indexOf(">4<")).toBeLessThan(html.indexOf(">5<"));
    expect(html).toContain('data-selected="true"');

    // Noul section: Yes/No verdict + exact % + semantic tones (ok / warn / danger)
    expect(html).toContain("Passes policy");
    expect(html).toContain("Yes · 86%");
    expect(html).toContain("ch-dec-bar-fill--ok");
    expect(html).toContain("Yes · 55%");
    expect(html).toContain("ch-dec-bar-fill--warn");
    expect(html).toContain("No · 22%");
    expect(html).toContain("ch-dec-bar-fill--danger");

    // Choice section: winner + description + descending ranked probabilities
    expect(html).toContain("Recommended action");
    expect(html).toContain('data-choice-winner="approve"');
    expect(html).toContain("Publish immediately");
    expect(html).toContain("79.0%");
    expect(html).toContain("18.0%");
    expect(html).toContain("3.0%");
    expect(html.indexOf("79.0%")).toBeLessThan(html.indexOf("18.0%"));
    expect(html.indexOf("18.0%")).toBeLessThan(html.indexOf("3.0%"));
  });
});

/* ───────────────────────── EmbeddingCard */

describe("EmbeddingCard", () => {
  it("renders dimensions, vector rows, L2 norms, 24-dim sparkline, and pairwise cosine similarity matrix & pairs", () => {
    const embedding: EmbeddingResult = {
      model: "openai/text-embedding-3-small",
      provider: "OpenAI",
      dimensions: 1536,
      items: [
        { index: 0, input: "Fast electric sports car", vector: [1, 0, 0, -0.5] },
        { index: 1, input: "Quick EV coupe", vector: [0.9, 0.1, 0, -0.45] },
        { index: 2, input: "Baking sourdough bread", vector: [0, 0, 1, 0] },
      ],
    };

    const html = renderToStaticMarkup(<EmbeddingCard embedding={embedding} />);

    expect(html).toContain("Embeddings");
    expect(html).toContain("text-embedding-3-small");
    expect(html).toContain("OpenAI");
    expect(html).toContain("1536d");
    expect(html).toContain("3 vectors");
    expect(html).toContain("Copy JSON");

    // Per-input rows
    expect(html).toContain("#1");
    expect(html).toContain("#2");
    expect(html).toContain("#3");
    expect(html).toContain("Fast electric sports car");
    expect(html).toContain("Baking sourdough bread");
    expect(html).toContain("‖v‖");
    expect(html).toContain("Copy vector");
    expect(html).toContain("ch-emb-spark");

    // Cosine similarity section (matrix + ranked pairs)
    expect(html).toContain("Cosine Similarity");
    expect(html).toContain("ch-emb-matrix");
    expect(html).toContain("#1 ↔ #2");
    expect(html).toContain("#1 ↔ #3");
    // #1 ↔ #2 is much closer than #1 ↔ #3, so it appears first in ranked pairs
    expect(html.indexOf("#1 ↔ #2")).toBeLessThan(html.indexOf("#1 ↔ #3"));
  });

  it("omits cosine similarity section when only a single vector is returned", () => {
    const embedding: EmbeddingResult = {
      model: "openai/text-embedding-3-large",
      dimensions: 3072,
      items: [{ index: 0, input: "Solo sentence", vector: [0.2, -0.4, 0.8] }],
    };

    const html = renderToStaticMarkup(<EmbeddingCard embedding={embedding} />);
    expect(html).toContain("3072d");
    expect(html).toContain("1 vector");
    expect(html).not.toContain("data-similarity-section");
  });
});

/* ───────────────────────── RerankCard */

describe("RerankCard", () => {
  it("renders ranked documents with relevance scores, original indices, query snippet, and clamp toggle", () => {
    const longText = "A very detailed technical explanation about vector search and hybrid reranking pipelines. ".repeat(5);
    const rerank: RerankResult = {
      model: "cohere/rerank-v3.5",
      provider: "Cohere",
      query: "How does semantic reranking work?",
      results: [
        { index: 2, relevanceScore: 0.984, document: "Cross-encoders score query-document pairs jointly." },
        { index: 0, relevanceScore: 0.612, document: longText },
        { index: 1, relevanceScore: 0.125, document: "Unrelated weather forecast." },
      ],
    };

    const html = renderToStaticMarkup(<RerankCard rerank={rerank} />);

    expect(html).toContain("Reranked Results");
    expect(html).toContain("rerank-v3.5");
    expect(html).toContain("Cohere");
    expect(html).toContain("3 results");
    expect(html).toContain("How does semantic reranking work?");
    expect(html).toContain("Copy JSON");

    // Rank badges, original indices (1-based display), scores, bars
    expect(html).toContain('data-rank="1"');
    expect(html).toContain("orig #3");
    expect(html).toContain("98.4%");
    expect(html).toContain("Cross-encoders score query-document pairs jointly.");

    expect(html).toContain('data-rank="2"');
    expect(html).toContain("orig #1");
    expect(html).toContain("61.2%");
    expect(html).toContain("is-clamped");
    expect(html).toContain("Show more");

    expect(html).toContain('data-rank="3"');
    expect(html).toContain("orig #2");
    expect(html).toContain("12.5%");
  });
});

/* ───────────────────────── AudioBlock, VideoBlock & UserVideoAttachment */

describe("MediaBlocks", () => {
  it("renders AudioBlock with <audio controls>, format badge, download control, and deduped transcript", () => {
    const audio: GeneratedAudio[] = [
      {
        id: "aud-1",
        ref: "data:audio/wav;base64,UklGRg==",
        mime: "audio/wav",
        transcript: "Hello from the speech model.",
      },
      {
        id: "aud-2",
        ref: "https://cdn.example.com/clip.opus",
        mime: "audio/opus",
        transcript: "Same as message body",
      },
    ];

    const html = renderToStaticMarkup(<AudioBlock audio={audio} messageText="Same as message body" />);

    expect(html).toContain("<audio");
    expect(html).toContain("controls=");
    expect(html).toContain('preload="metadata"');
    expect(html).toContain('src="data:audio/wav;base64,UklGRg=="');
    expect(html).toContain("WAV");
    expect(html).toContain("OPUS");
    expect(html).toContain("Download audio (WAV)");
    expect(html).toContain("Download audio (OPUS)");
    // First clip has distinct transcript → shown in collapsible <details>
    expect(html).toContain("<details");
    expect(html).toContain("Hello from the speech model.");
    // Second clip transcript equals messageText → not duplicated
    expect(html).not.toContain("Same as message body");
  });

  it("renders VideoBlock with <video controls playsInline>, poster, duration badge, and download control", () => {
    const videos: GeneratedVideo[] = [
      {
        ref: "https://cdn.example.com/demo.mp4",
        mime: "video/mp4",
        posterRef: "https://cdn.example.com/poster.jpg",
        durationSec: 8,
      },
    ];

    const html = renderToStaticMarkup(<VideoBlock videos={videos} />);

    expect(html).toContain("<video");
    expect(html).toContain("controls=");
    expect(html).toContain('playsinline=""');
    expect(html).toContain('preload="metadata"');
    expect(html).toContain('src="https://cdn.example.com/demo.mp4"');
    expect(html).toContain('poster="https://cdn.example.com/poster.jpg"');
    expect(html).toContain("MP4");
    expect(html).toContain("8s");
    expect(html).toContain("Download video (MP4)");
  });

  it("renders UserVideoAttachment inside UserMessage with inline <video>, filename & size while keeping other attachments", () => {
    const videoAtt: Attachment = {
      id: "att-vid",
      kind: "video",
      name: "screen-capture.mp4",
      mime: "video/mp4",
      dataUrl: "data:video/mp4;base64,AAAA",
      size: 2_500_000,
    };
    const pdfAtt: Attachment = {
      id: "att-pdf",
      kind: "pdf",
      name: "report.pdf",
      mime: "application/pdf",
      dataUrl: "data:application/pdf;base64,JVBERg==",
      size: 10240,
    };

    const directHtml = renderToStaticMarkup(<UserVideoAttachment attachment={videoAtt} />);
    expect(directHtml).toContain("<video");
    expect(directHtml).toContain("screen-capture.mp4");
    expect(directHtml).toContain("2.4 MB");

    const conv = seedConv([
      {
        id: "u-vid",
        parentId: null,
        role: "user",
        content: "Summarize this recording",
        createdAt: 1000,
        attachments: [videoAtt, pdfAtt],
      },
    ]);
    const msg = msgStore.get().byConv[conv.id].byId["u-vid"];
    const userHtml = renderToStaticMarkup(<UserMessage msg={msg} mode="chat" enter={false} />);
    expect(userHtml).toContain("<video");
    expect(userHtml).toContain("screen-capture.mp4");
    expect(userHtml).toContain("report.pdf");
    expect(userHtml).toContain("Summarize this recording");
  });
});

/* ───────────────────────── AssistantMessage integration */

describe("AssistantMessage modality integration", () => {
  it("renders pure media and lazy structured modality cards cleanly when content is empty", async () => {
    await Promise.all([loadDecisionCard(), loadModalityCards()]);
    await new Promise((r) => setTimeout(r, 0));

    const conv = seedConv([
      {
        id: "a-mod",
        parentId: null,
        role: "assistant",
        content: "",
        createdAt: 2000,
        audio: [{ ref: "data:audio/mp3;base64,SUQz", mime: "audio/mpeg", transcript: "Spoken output" }],
        videos: [{ ref: "https://cdn.example.com/out.webm", mime: "video/webm", durationSec: 5 }],
        decision: {
          model: "openrouter/decisions-v1",
          answers: { clarity: { type: "noul", noul: 0.91 } },
        },
        embedding: {
          model: "openai/text-embedding-3-small",
          dimensions: 3,
          items: [{ index: 0, input: "Hello", vector: [1, 0, 0] }],
        },
        rerank: {
          model: "cohere/rerank-v3.5",
          query: "test query",
          results: [{ index: 0, relevanceScore: 0.95, document: "Top hit" }],
        },
      },
    ]);

    const msg = msgStore.get().byConv[conv.id].byId["a-mod"];
    // Trigger lazy resolution then render resolved tree
    renderToStaticMarkup(<AssistantMessage msg={msg} isLast />);
    await new Promise((r) => setTimeout(r, 0));
    const html = renderToStaticMarkup(<AssistantMessage msg={msg} isLast />);

    expect(html).not.toContain("Waiting for");
    expect(html).toContain("MP3");
    expect(html).toContain("Spoken output");
    expect(html).toContain("WEBM");
    expect(html).toContain("5s");
    expect(html).toContain("Decision Evaluation");
    expect(html).toContain("Yes · 91%");
    expect(html).toContain("Embeddings");
    expect(html).toContain("3d");
    expect(html).toContain("Reranked Results");
    expect(html).toContain("Top hit");
  });

  it("clears the waiting state as soon as live streaming media/structured output arrives", () => {
    const conv = seedConv([
      {
        id: "a-live",
        parentId: null,
        role: "assistant",
        content: "",
        pending: true,
        createdAt: 2000,
      },
    ]);
    const msg = msgStore.get().byConv[conv.id].byId["a-live"];

    streamStore.begin(conv.id, "a-live");
    streamStore.push("a-live", {
      audio: [{ ref: "data:audio/flac;base64,ZkxhQw==", mime: "audio/flac" }],
    });

    const html = renderToStaticMarkup(<AssistantMessage msg={msg} isLast />);
    expect(html).not.toContain("Waiting for");
    expect(html).toContain("FLAC");
    expect(html).toContain("<audio");
  });
});
