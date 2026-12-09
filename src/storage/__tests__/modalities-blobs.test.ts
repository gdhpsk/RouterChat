import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installLocalStorage, resetEnv } from "../../state/__tests__/env";
import {
  __resetActionsState,
  appendMessage,
  exportAll,
  exportConversation,
  flushPersistence,
  importFile,
  ingestDataUrl,
  newConversation,
  resolveBlobForApi,
  runMaintenanceNow,
  setDecisionRubric,
  setRerankDocs,
} from "../../state/actions";
import { convStore } from "../../state/stores";
import { collectMessageBlobHashes, hashOf, type BlobRecord } from "../blobs";
import { getAll } from "../db";
import { repo } from "../repo";
import { DEFAULT_SETTINGS, DEFAULT_VOICE_SETTINGS, loadSettings, normalizeSettings, saveSettings } from "../settings";
import type { ChatMessage, DecisionResult, EmbeddingResult, RerankResult } from "../../core/types";

const AUDIO_DATA = "data:audio/mpeg;base64,SUQzBAAAAAAAI1RTU0UAAAAPAAADTGF2ZjU4Ljc2LjEwMAAAAAAAAAAAAAAA";
const VIDEO_DATA = "data:video/mp4;base64,AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDE=";
const ATT_VIDEO_DATA = "data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQRChYECGFOAZwH/////////";
const POSTER_PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

beforeEach(async () => {
  await resetEnv();
  convStore.set({ byId: {}, loaded: true });
});

afterEach(() => {
  __resetActionsState();
});

describe("blob GC retains audio, video, poster, and video attachment BlobRefs", () => {
  it("keeps all modality blobs referenced on messages while sweeping unreferenced old blobs", async () => {
    const c = newConversation({ mode: "chat" });
    const audioRef = await ingestDataUrl(AUDIO_DATA, { thumb: false });
    const videoRef = await ingestDataUrl(VIDEO_DATA, { thumb: false });
    const posterRef = await ingestDataUrl(POSTER_PNG, { thumb: false });
    const attVideoRef = await ingestDataUrl(ATT_VIDEO_DATA, { thumb: false });

    appendMessage(c.id, {
      id: "u1",
      role: "user",
      content: "Check this video",
      createdAt: 1,
      attachments: [{ id: "att1", kind: "video", name: "in.webm", mime: "video/webm", size: 42, dataUrl: attVideoRef }],
    });
    const asst = appendMessage(c.id, {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 2,
      audio: [{ ref: audioRef, mime: "audio/mpeg", transcript: "Hi", id: "aud_1" }],
      videos: [{ ref: videoRef, mime: "video/mp4", posterRef, durationSec: 4 }],
    });

    // Verify explicit message collector captures all refs
    const collected = collectMessageBlobHashes(asst);
    expect(collected.has(hashOf(audioRef))).toBe(true);
    expect(collected.has(hashOf(videoRef))).toBe(true);
    expect(collected.has(hashOf(posterRef))).toBe(true);

    // Backdate every blob beyond the 1h GC grace period + insert an unreferenced stale blob
    const staleHash = "f".repeat(64);
    const oldTime = Date.now() - 2 * 3600_000;
    const allBlobs = await getAll<BlobRecord>("blobs");
    await repo.bulk([
      {
        store: "blobs",
        put: [
          ...allBlobs.map((b) => ({ ...b, createdAt: oldTime })),
          { hash: staleHash, mime: "application/octet-stream", size: 4, data: new Blob(["dead"]), createdAt: oldTime },
        ],
      },
    ]);

    await flushPersistence();
    await runMaintenanceNow();

    const remaining = new Set((await getAll<BlobRecord>("blobs")).map((b) => b.hash));
    expect(remaining.has(hashOf(audioRef))).toBe(true);
    expect(remaining.has(hashOf(videoRef))).toBe(true);
    expect(remaining.has(hashOf(posterRef))).toBe(true);
    expect(remaining.has(hashOf(attVideoRef))).toBe(true);
    expect(remaining.has(staleHash)).toBe(false);
  });
});

describe("voice settings defaults and normalization", () => {
  beforeEach(() => {
    installLocalStorage();
  });

  it("exports DEFAULT_VOICE_SETTINGS and preserves DEFAULT_SETTINGS compatibility", () => {
    expect(DEFAULT_VOICE_SETTINGS).toEqual({
      sttModel: null,
      ttsModel: null,
      ttsVoice: "alloy",
      ttsSpeed: 1,
      autoSend: false,
      autoSpeak: false,
      continuous: false,
    });
    expect(loadSettings()).toEqual(DEFAULT_SETTINGS);
    expect(loadSettings().voice).toBeUndefined();
  });

  it("merges partial voice settings cleanly and clamps ttsSpeed", () => {
    saveSettings({
      ...DEFAULT_SETTINGS,
      voice: { ...DEFAULT_VOICE_SETTINGS, sttModel: "openrouter:openai/whisper-1", autoSend: true, ttsSpeed: 1.5 },
    });
    const loaded = loadSettings();
    expect(loaded.voice).toEqual({
      sttModel: "openrouter:openai/whisper-1",
      ttsModel: null,
      ttsVoice: "alloy",
      ttsSpeed: 1.5,
      autoSend: true,
      autoSpeak: false,
      continuous: false,
    });

    const partial = normalizeSettings({ voice: { autoSpeak: true, ttsSpeed: 9 } });
    expect(partial.voice).toEqual({
      sttModel: null,
      ttsModel: null,
      ttsVoice: "alloy",
      ttsSpeed: 2,
      autoSend: false,
      autoSpeak: true,
      continuous: false,
    });
  });
});

describe("export and import preserve all modality outputs", () => {
  it("round-trips audio, videos, video attachments, decision, embedding, rerank, and conversation configs in JSON backup", async () => {
    const c = newConversation({ mode: "chat", title: "Modalities Test" });
    setDecisionRubric(c.id, {
      name: "Eval",
      questions: { q1: { type: "noul", instructions: "Rate 0-1" } },
    });
    setRerankDocs(c.id, ["Alpha", "Beta"]);

    const audioRef = await ingestDataUrl(AUDIO_DATA, { thumb: false });
    const videoRef = await ingestDataUrl(VIDEO_DATA, { thumb: false });
    const posterRef = await ingestDataUrl(POSTER_PNG, { thumb: false });
    const attVideoRef = await ingestDataUrl(ATT_VIDEO_DATA, { thumb: false });

    const decision: DecisionResult = {
      id: "dec_1",
      answers: { q1: { type: "noul", noul: 0.85, confidence: 0.9 } },
    };
    const embedding: EmbeddingResult = {
      dimensions: 4,
      items: [{ index: 0, input: "hello", vector: [0.1, 0.2, 0.3, 0.4] }],
    };
    const rerank: RerankResult = {
      query: "alpha",
      results: [{ index: 0, relevanceScore: 0.97, document: "Alpha" }],
    };

    appendMessage(c.id, {
      id: "u1",
      role: "user",
      content: "Evaluate all modalities",
      createdAt: 1,
      attachments: [{ id: "att1", kind: "video", name: "clip.webm", mime: "video/webm", size: 42, dataUrl: attVideoRef }],
    });
    appendMessage(c.id, {
      id: "a1",
      role: "assistant",
      content: "",
      createdAt: 2,
      audio: [{ ref: audioRef, mime: "audio/mpeg", transcript: "Spoken out", id: "aud_9", expiresAt: 555 }],
      videos: [{ ref: videoRef, mime: "video/mp4", posterRef, durationSec: 3.5 }],
      decision,
      embedding,
      rerank,
    });
    await flushPersistence();

    // Markdown export represents all modalities gracefully
    const md = await (await exportConversation(c.id, "markdown")).text();
    expect(md).toContain("Spoken out");
    expect(md).toContain("Video (video/mp4, 3.5s)");
    expect(md).toContain("Decision evaluation");
    expect(md).toContain("Embeddings: 1 vector (4d)");
    expect(md).toContain("Reranked results (1)");
    expect(md).toContain("0.970");

    // HTML export renders audio, video, decision, embedding, rerank
    const html = await (await exportConversation(c.id, "html")).text();
    expect(html).toContain("<audio controls");
    expect(html).toContain("<video controls");
    expect(html).toContain("Decision evaluation");
    expect(html).toContain("Embeddings");
    expect(html).toContain("Reranked results");

    // Full v2 JSON backup round-trip into a fresh DB
    const backupText = await (await exportAll()).text();
    expect(backupText).toContain(AUDIO_DATA);
    expect(backupText).toContain(VIDEO_DATA);

    await resetEnv();
    convStore.set({ byId: {}, loaded: true });
    const counts = await importFile(new File([backupText], "modalities.json"));
    expect(counts.conversations).toBe(1);

    const importedConv = convStore.get().byId[c.id];
    expect(importedConv.decisionRubric?.name).toBe("Eval");
    expect(importedConv.rerankDocs).toEqual(["Alpha", "Beta"]);

    const rows = (await repo.loadMessages(c.id)).sort((a, b) => a.seq - b.seq);
    expect(rows).toHaveLength(2);
    expect(rows[0].attachments?.[0].dataUrl).toMatch(/^rcblob:/);
    expect(await resolveBlobForApi(rows[0].attachments![0].dataUrl!)).toBe(ATT_VIDEO_DATA);

    const importedAsst = rows[1] as ChatMessage;
    expect(importedAsst.audio?.[0].ref).toMatch(/^rcblob:/);
    expect(importedAsst.audio?.[0]).toMatchObject({ mime: "audio/mpeg", transcript: "Spoken out", id: "aud_9", expiresAt: 555 });
    expect(await resolveBlobForApi(importedAsst.audio![0].ref)).toBe(AUDIO_DATA);

    expect(importedAsst.videos?.[0].ref).toMatch(/^rcblob:/);
    expect(importedAsst.videos?.[0].posterRef).toMatch(/^rcblob:/);
    expect(importedAsst.videos?.[0].durationSec).toBe(3.5);
    expect(await resolveBlobForApi(importedAsst.videos![0].ref)).toBe(VIDEO_DATA);
    expect(await resolveBlobForApi(importedAsst.videos![0].posterRef!)).toBe(POSTER_PNG);

    expect(importedAsst.decision).toEqual(decision);
    expect(importedAsst.embedding).toEqual(embedding);
    expect(importedAsst.rerank).toEqual(rerank);
  });
});
