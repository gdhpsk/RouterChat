import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetEnv } from "../../state/__tests__/env";
import {
  __resetActionsState,
  appendMessage,
  flushPersistence,
  getPath,
  ingestDataUrl,
  newConversation,
  resolveBlobForApi,
  setDecisionRubric,
  setRerankDocs,
  updateSettings,
} from "../../state/actions";
import { convStore } from "../../state/stores";
import { __resetStream, streamStore } from "../../state/stream";
import { getAll } from "../../storage/db";
import type { BlobRecord } from "../../storage/blobs";
import { repo } from "../../storage/repo";
import type { DecisionResult, DecisionRubric, Dialect, EmbeddingResult, GeneratedAudio, GeneratedVideo, RerankResult } from "../../core/types";
import { createEngine, type EngineHandle } from "../index";
import { buildRequest, SPECIALIZED_DIALECTS } from "../request";
import { MAX_REMOTE_VIDEO_BYTES } from "../turn";
import { fakeCall, fakeProviders } from "./fakes";

const AUDIO_DATA = "data:audio/mpeg;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU4Ljc2LjEwMAAAAAAAAAAAAAAA";
const VIDEO_DATA = "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE=";
const POSTER_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

let eng: EngineHandle | null = null;

beforeEach(async () => {
  await resetEnv();
  convStore.set({ byId: {}, loaded: true });
});

afterEach(() => {
  eng?.dispose();
  eng = null;
  __resetStream();
  __resetActionsState();
});

describe("streamStore modality deltas", () => {
  it("appends audio/videos and replaces decision/embedding/rerank", () => {
    streamStore.begin("c1", "m1");
    const init = streamStore.get("m1");
    expect(init?.audio).toEqual([]);
    expect(init?.videos).toEqual([]);
    expect(init?.decision).toBeUndefined();
    expect(init?.embedding).toBeUndefined();
    expect(init?.rerank).toBeUndefined();

    streamStore.status("m1", "Generating audio…");
    expect(streamStore.get("m1")?.status).toBe("Generating audio…");

    const a1: GeneratedAudio = { ref: AUDIO_DATA, mime: "audio/mpeg", transcript: "Hello" };
    const a2: GeneratedAudio = { ref: "https://cdn.example/a2.mp3", mime: "audio/mpeg", id: "aud_2", expiresAt: 9999 };
    streamStore.push("m1", { audio: [a1] });
    expect(streamStore.get("m1")?.status).toBeUndefined();
    expect(streamStore.get("m1")?.firstTokenAt).toBeDefined();
    streamStore.push("m1", { audio: [a2] });
    expect(streamStore.get("m1")?.audio).toEqual([a1, a2]);

    const v1: GeneratedVideo = { ref: VIDEO_DATA, mime: "video/mp4", durationSec: 5 };
    const v2: GeneratedVideo = { ref: "https://cdn.example/v2.mp4", mime: "video/mp4", posterRef: POSTER_PNG, durationSec: 8 };
    streamStore.push("m1", { videos: [v1] });
    streamStore.push("m1", { videos: [v2] });
    expect(streamStore.get("m1")?.videos).toEqual([v1, v2]);

    const d1: DecisionResult = { answers: { q1: { type: "score", score: 3 } } };
    const d2: DecisionResult = { id: "dec_2", answers: { q1: { type: "score", score: 5, confidence: 0.95 } } };
    streamStore.push("m1", { decision: d1 });
    expect(streamStore.get("m1")?.decision).toEqual(d1);
    streamStore.push("m1", { decision: d2 });
    expect(streamStore.get("m1")?.decision).toEqual(d2);

    const e1: EmbeddingResult = { dimensions: 3, items: [{ index: 0, input: "a", vector: [1, 2, 3] }] };
    const e2: EmbeddingResult = { dimensions: 2, items: [{ index: 0, input: "b", vector: [0.5, 0.5] }] };
    streamStore.push("m1", { embedding: e1 });
    streamStore.push("m1", { embedding: e2 });
    expect(streamStore.get("m1")?.embedding).toEqual(e2);

    const r1: RerankResult = { query: "q", results: [{ index: 0, relevanceScore: 0.4, document: "d0" }] };
    const r2: RerankResult = { query: "q", results: [{ index: 1, relevanceScore: 0.9, document: "d1" }] };
    streamStore.push("m1", { rerank: r1 });
    streamStore.push("m1", { rerank: r2 });
    expect(streamStore.get("m1")?.rerank).toEqual(r2);
  });
});

describe("conversation rubric and rerank docs actions", () => {
  it("setDecisionRubric and setRerankDocs persist and clear cleanly", async () => {
    const c = newConversation({ mode: "chat" });
    const rubric: DecisionRubric = {
      name: "Quality",
      questions: { clarity: { type: "score", instructions: "Rate clarity", criteria: ["1: Poor", "5: Clear"] } },
    };
    setDecisionRubric(c.id, rubric);
    setRerankDocs(c.id, ["Doc A", "Doc B"]);
    expect(convStore.get().byId[c.id].decisionRubric).toEqual(rubric);
    expect(convStore.get().byId[c.id].rerankDocs).toEqual(["Doc A", "Doc B"]);

    await flushPersistence();
    const persisted = await repo.getConversation(c.id);
    expect(persisted?.decisionRubric).toEqual(rubric);
    expect(persisted?.rerankDocs).toEqual(["Doc A", "Doc B"]);

    setDecisionRubric(c.id, undefined);
    setRerankDocs(c.id, undefined);
    expect(convStore.get().byId[c.id].decisionRubric).toBeUndefined();
    expect(convStore.get().byId[c.id].rerankDocs).toBeUndefined();
  });
});

describe("request preparation for modalities", () => {
  it("resolves kind=video attachment BlobRef to data URL and passes decisionQuestions & rerankDocs", async () => {
    const providers = fakeProviders();
    const call = fakeCall();
    const rt = { providers, call, now: () => 1_000, instructions: new Map(), env: { value: null, loaded: false } } as never;
    const c = newConversation({ mode: "chat", model: "openrouter:google/gemini-2.5-pro" });
    const videoRef = await ingestDataUrl(VIDEO_DATA, { thumb: false });
    const rubric: DecisionRubric = {
      questions: { tone: { type: "choice", instructions: "Pick tone", criteria: { a: "Friendly", b: "Formal" } } },
    };
    setDecisionRubric(c.id, rubric);
    setRerankDocs(c.id, ["Candidate 1", "Candidate 2"]);
    appendMessage(c.id, {
      id: "u1",
      role: "user",
      content: "Analyze this clip",
      createdAt: 1,
      attachments: [{ id: "att1", kind: "video", name: "clip.mp4", mime: "video/mp4", size: 32, dataUrl: videoRef }],
    });

    const conv = convStore.get().byId[c.id];
    const built = await buildRequest(rt, conv, getPath(c.id));
    expect(built.request.messages[0].attachments?.[0].dataUrl).toBe(VIDEO_DATA);
    expect(built.request.params.decisionQuestions).toEqual(rubric.questions);
    expect(built.request.params.rerankDocs).toEqual(["Candidate 1", "Candidate 2"]);
  });

  it("omits empty decisionQuestions and empty rerankDocs", async () => {
    const providers = fakeProviders();
    const call = fakeCall();
    const rt = { providers, call, now: () => 1_000, instructions: new Map(), env: { value: null, loaded: false } } as never;
    const c = newConversation({ mode: "chat" });
    setDecisionRubric(c.id, { questions: {} });
    setRerankDocs(c.id, []);
    appendMessage(c.id, { id: "u1", role: "user", content: "hi", createdAt: 1 });

    const built = await buildRequest(rt, convStore.get().byId[c.id], getPath(c.id));
    expect(built.request.params.decisionQuestions).toBeUndefined();
    expect(built.request.params.rerankDocs).toBeUndefined();
  });

  it.each([...SPECIALIZED_DIALECTS] as Dialect[])(
    "strips workspace/MCP/web tools and agent system prompt wrappers for %s dialect",
    async (dialect) => {
      updateSettings((s) => ({
        ...s,
        agentInstructions: "Global agent wrapper",
      }));
      const providers = fakeProviders();
      providers.dialect = dialect;
      const call = fakeCall();
      const rt = { providers, call, now: () => 1_000, instructions: new Map(), env: { value: null, loaded: false } } as never;
      const c = newConversation({
        mode: "workspace",
        workspace: "C:\\proj",
        systemPrompt: "Plain user instructions",
        tools: { web: true, connectors: "all", computer: false },
      });
      appendMessage(c.id, { id: "u1", role: "user", content: "run", createdAt: 1 });

      const built = await buildRequest(rt, convStore.get().byId[c.id], getPath(c.id));
      expect(built.request.dialect).toBe(dialect);
      expect(built.request.tools).toEqual([]);
      expect(built.ts.harness).toBe(false);
      expect(built.ts.defs).toEqual([]);
      expect(built.request.system).toBe("Plain user instructions");
      expect(built.request.system).not.toContain("<user_system_prompt>");
      expect(built.request.system).not.toContain("Global agent wrapper");
    },
  );
});

describe("engine turn modality execution & media ingestion", () => {
  it("persists audio delta, ingests data: audio into BlobRef, preserves metadata, and sets transcript preview", async () => {
    const providers = fakeProviders([
      {
        audio: [{ ref: AUDIO_DATA, mime: "audio/mpeg", transcript: "Spoken reply", id: "aud_1", expiresAt: 123456789 }],
      },
    ]);
    providers.dialect = "speech";
    eng = createEngine({ providers, call: fakeCall() }, { userCommands: false });
    const c = newConversation({ mode: "chat" });
    await eng.send(c.id, { text: "Say hello" });
    await eng.waitIdle(c.id);

    const path = getPath(c.id);
    const asst = path[path.length - 1];
    expect(asst.error).toBeUndefined();
    expect(asst.audio).toHaveLength(1);
    expect(asst.audio?.[0].ref).toMatch(/^rcblob:[0-9a-f]{64}$/);
    expect(asst.audio?.[0]).toMatchObject({ mime: "audio/mpeg", transcript: "Spoken reply", id: "aud_1", expiresAt: 123456789 });
    expect(await resolveBlobForApi(asst.audio![0].ref)).toBe(AUDIO_DATA);
    expect(convStore.get().byId[c.id].preview).toBe("Spoken reply");
  });

  it("uses 'Generated audio' preview when audio has no transcript and falls back gracefully on remote audio fetch failure", async () => {
    const remoteUrl = "https://cdn.example/clip.mp3";
    const providers = fakeProviders([
      { audio: [{ ref: remoteUrl, mime: "audio/mpeg" }] },
    ]);
    providers.dialect = "speech";
    const call = fakeCall({
      net_fetch: () => {
        throw new Error("network down");
      },
    });
    eng = createEngine({ providers, call }, { userCommands: false });
    const c = newConversation({ mode: "chat" });
    await eng.send(c.id, { text: "Speak" });
    await eng.waitIdle(c.id);

    const asst = getPath(c.id).at(-1)!;
    expect(asst.error).toBeUndefined();
    expect(asst.audio?.[0]).toEqual({ ref: remoteUrl, mime: "audio/mpeg" });
    expect(convStore.get().byId[c.id].preview).toBe("Generated audio");
  });

  it("ingests data: video & posterRef into BlobRefs, preserves metadata, and sets 'Generated video' preview", async () => {
    const providers = fakeProviders([
      {
        videos: [{ ref: VIDEO_DATA, mime: "video/mp4", posterRef: POSTER_PNG, durationSec: 6.5 }],
      },
    ]);
    providers.dialect = "video";
    eng = createEngine({ providers, call: fakeCall() }, { userCommands: false });
    const c = newConversation({ mode: "chat" });
    await eng.send(c.id, { text: "Make a video" });
    await eng.waitIdle(c.id);

    const asst = getPath(c.id).at(-1)!;
    expect(asst.error).toBeUndefined();
    expect(asst.videos).toHaveLength(1);
    expect(asst.videos?.[0].ref).toMatch(/^rcblob:[0-9a-f]{64}$/);
    expect(asst.videos?.[0].posterRef).toMatch(/^rcblob:[0-9a-f]{64}$/);
    expect(asst.videos?.[0].mime).toBe("video/mp4");
    expect(asst.videos?.[0].durationSec).toBe(6.5);
    expect(await resolveBlobForApi(asst.videos![0].ref)).toBe(VIDEO_DATA);
    expect(convStore.get().byId[c.id].preview).toBe("Generated video");
  });

  it("falls back to remote URL for oversized https videos without OOMing IndexedDB", async () => {
    const remoteUrl = "https://cdn.example/huge.mp4";
    const providers = fakeProviders([
      { videos: [{ ref: remoteUrl, mime: "video/mp4", durationSec: 60 }] },
    ]);
    providers.dialect = "video";
    const call = fakeCall({
      net_fetch: () => ({
        status: 200,
        headers: [
          ["content-type", "video/mp4"],
          ["content-length", String(MAX_REMOTE_VIDEO_BYTES + 1)],
        ],
        body: "",
        bodyBase64: "AAAA",
      }),
    });
    eng = createEngine({ providers, call }, { userCommands: false });
    const c = newConversation({ mode: "chat" });
    await eng.send(c.id, { text: "Long video" });
    await eng.waitIdle(c.id);

    const asst = getPath(c.id).at(-1)!;
    expect(asst.error).toBeUndefined();
    expect(asst.videos?.[0]).toEqual({ ref: remoteUrl, mime: "video/mp4", durationSec: 60 });
    expect((await getAll<BlobRecord>("blobs")).length).toBe(0);
  });

  it("keeps incognito generated audio/video blobs memory-only (never written to IndexedDB)", async () => {
    const providers = fakeProviders([
      {
        audio: [{ ref: AUDIO_DATA, mime: "audio/mpeg", transcript: "Secret audio" }],
        videos: [{ ref: VIDEO_DATA, mime: "video/mp4", durationSec: 2 }],
      },
    ]);
    eng = createEngine({ providers, call: fakeCall() }, { userCommands: false });
    const c = newConversation({ mode: "chat", incognito: true });
    await eng.send(c.id, { text: "Secret" });
    await eng.waitIdle(c.id);

    const asst = getPath(c.id).at(-1)!;
    expect(asst.audio?.[0].ref).toMatch(/^rcblob:/);
    expect(asst.videos?.[0].ref).toMatch(/^rcblob:/);
    expect((await getAll<BlobRecord>("blobs")).length).toBe(0);
    expect(await resolveBlobForApi(asst.audio![0].ref)).toBe(AUDIO_DATA);
    expect(await resolveBlobForApi(asst.videos![0].ref)).toBe(VIDEO_DATA);
  });

  it("persists decision, embedding, and rerank results with non-empty success and human-readable previews", async () => {
    const decision: DecisionResult = {
      id: "dec_1",
      model: "google/gemini-2.5-flash",
      answers: { safety: { type: "choice", choice: "safe", confidence: 0.98 } },
    };
    const embedding: EmbeddingResult = {
      model: "openai/text-embedding-3-small",
      dimensions: 1536,
      items: [{ index: 0, input: "hello", vector: [0.1, 0.2, 0.3] }],
    };
    const rerank: RerankResult = {
      model: "cohere/rerank-v3.5",
      query: "router",
      results: [
        { index: 1, relevanceScore: 0.92, document: "RouterChat guide" },
        { index: 0, relevanceScore: 0.15, document: "Unrelated note" },
      ],
    };

    const providers = fakeProviders([{ decision }, { embedding }, { rerank }]);
    eng = createEngine({ providers, call: fakeCall() }, { userCommands: false });

    // Decisions
    providers.dialect = "decisions";
    const cDec = newConversation({ mode: "chat" });
    const rubric: DecisionRubric = {
      questions: { safety: { type: "choice", instructions: "Check safety", criteria: { safe: "Safe", unsafe: "Unsafe" } } },
    };
    setDecisionRubric(cDec.id, rubric);
    await eng.send(cDec.id, { text: "Evaluate this" });
    await eng.waitIdle(cDec.id);
    expect(providers.requests[0].params.decisionQuestions).toEqual(rubric.questions);
    expect(getPath(cDec.id).at(-1)?.error).toBeUndefined();
    expect(getPath(cDec.id).at(-1)?.decision).toEqual(decision);
    expect(convStore.get().byId[cDec.id].preview).toBe("Decision evaluation");

    // Embeddings
    providers.dialect = "embeddings";
    const cEmb = newConversation({ mode: "chat" });
    await eng.send(cEmb.id, { text: "Embed me" });
    await eng.waitIdle(cEmb.id);
    expect(getPath(cEmb.id).at(-1)?.error).toBeUndefined();
    expect(getPath(cEmb.id).at(-1)?.embedding).toEqual(embedding);
    expect(convStore.get().byId[cEmb.id].preview).toBe("Embeddings (1536d)");

    // Rerank
    providers.dialect = "rerank";
    const cRerank = newConversation({ mode: "chat" });
    setRerankDocs(cRerank.id, ["Unrelated note", "RouterChat guide"]);
    await eng.send(cRerank.id, { text: "router" });
    await eng.waitIdle(cRerank.id);
    expect(providers.requests[2].params.rerankDocs).toEqual(["Unrelated note", "RouterChat guide"]);
    expect(getPath(cRerank.id).at(-1)?.error).toBeUndefined();
    expect(getPath(cRerank.id).at(-1)?.rerank).toEqual(rerank);
    expect(convStore.get().byId[cRerank.id].preview).toBe("Reranked 2 docs");
  });
});
