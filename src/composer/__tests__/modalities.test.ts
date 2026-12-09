import { describe, expect, it } from "vitest";
import type { Modality, ModelCaps, ModelInfo, ParamState, ProviderConfig } from "../../core/types";
import {
  listSttModels,
  listTtsModels,
  pickSpeechTarget,
  pickTranscriber,
  stripMarkdownForSpeech,
} from "../logic/voice";
import {
  EMPTY_FILTER,
  MODALITY_TABS,
  filterModels,
  matchesModality,
  modalityCounts,
  modelModalityBadges,
  type ModalityFacet,
} from "../models/rank";
import {
  audioBlobToPending,
  fileToComposerAttachment,
  inferAudioMime,
  inferVideoMime,
  isAudioFile,
  isVideoFile,
} from "../attach";
import {
  DECISION_PRESETS,
  cloneDecisionPreset,
  isAudioReplyMode,
  modalityPlaceholder,
  parseRubricJson,
  primaryModalityOf,
  readAudioVoice,
  readSpeechParams,
  readVideoParams,
  supportsAudioReply,
  writeAudioReplyMode,
  writeAudioVoice,
  writeSpeechParam,
  writeVideoParam,
} from "../logic/modality";
import { splitBulkDocs } from "../RerankDocs";

function caps(p: Partial<ModelCaps> = {}): ModelCaps {
  return {
    input: ["text"],
    output: ["text"],
    tools: true,
    toolChoice: true,
    parallelTools: true,
    reasoning: null,
    structured: null,
    webSearch: null,
    promptCaching: null,
    params: null,
    source: "provider",
    ...p,
  };
}

function model(ref: string, output: Modality[], extra: Partial<ModelInfo> = {}, extraCaps: Partial<ModelCaps> = {}): ModelInfo {
  const i = ref.indexOf(":");
  const providerId = ref.slice(0, i);
  const id = ref.slice(i + 1);
  return { id, name: extra.name ?? id, ref, providerId, caps: caps({ output, ...extraCaps }), ...extra };
}

const emptyParams = (): ParamState => ({ enabled: {}, values: {}, extraBody: "" });

/* ───────────────────────── Voice-to-AI helpers */

describe("voice.ts STT/TTS model picking & markdown stripping", () => {
  const cfgs: ProviderConfig[] = [
    { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true },
    { id: "openai", kind: "openai", label: "OpenAI", enabled: true },
    { id: "groq", kind: "groq", label: "Groq", enabled: true },
    { id: "anthropic", kind: "anthropic", label: "Anthropic", enabled: true },
  ];

  const catalog: ModelInfo[] = [
    model("openrouter:openai/whisper-1", ["transcription"], { name: "OpenAI: Whisper v1" }, { input: ["audio"] }),
    model("openrouter:deepgram/nova-3", ["transcription"], { name: "Deepgram: Nova 3" }, { input: ["audio"] }),
    model("openrouter:openai/gpt-4o-mini-tts", ["speech"], { name: "OpenAI: GPT-4o Mini TTS" }),
    model("openrouter:elevenlabs/eleven-v3", ["speech"], { name: "ElevenLabs: v3" }),
    model("openrouter:anthropic/claude-sonnet-4.5", ["text"], { name: "Claude Sonnet 4.5" }),
  ];

  it("picks OpenRouter JSON transcriber when only OpenRouter has a key", () => {
    const t = pickTranscriber(cfgs, (id) => id === "openrouter", catalog);
    expect(t).toEqual({
      providerId: "openrouter",
      url: "https://openrouter.ai/api/v1/audio/transcriptions",
      model: "openai/whisper-1",
      ref: "openrouter:openai/whisper-1",
      label: "OpenRouter",
      mode: "json",
    });
  });

  it("falls back to openai/whisper-1 on OpenRouter even before catalog loads", () => {
    const t = pickTranscriber(cfgs, (id) => id === "openrouter");
    expect(t?.mode).toBe("json");
    expect(t?.model).toBe("openai/whisper-1");
    expect(t?.url).toBe("https://openrouter.ai/api/v1/audio/transcriptions");
  });

  it("uses multipart mode for OpenAI and Groq and prefers groq → openai → openrouter", () => {
    const groq = pickTranscriber(cfgs, () => true, catalog);
    expect(groq?.providerId).toBe("groq");
    expect(groq?.mode).toBe("multipart");

    const oai = pickTranscriber(cfgs, (id) => id === "openai" || id === "openrouter", catalog);
    expect(oai?.providerId).toBe("openai");
    expect(oai?.mode).toBe("multipart");
  });

  it("respects preferredRef when its provider is enabled and keyed, else falls back", () => {
    const pref = pickTranscriber(cfgs, () => true, catalog, "openrouter:deepgram/nova-3");
    expect(pref?.ref).toBe("openrouter:deepgram/nova-3");
    expect(pref?.mode).toBe("json");

    const fallback = pickTranscriber(cfgs, (id) => id === "openai", catalog, "openrouter:deepgram/nova-3");
    expect(fallback?.providerId).toBe("openai");
    expect(fallback?.mode).toBe("multipart");
  });

  it("lists selectable STT and TTS models across OpenRouter, OpenAI, and Groq", () => {
    const stt = listSttModels(cfgs, () => true, catalog);
    expect(stt.map((m) => m.ref)).toEqual([
      "openrouter:openai/whisper-1",
      "openrouter:deepgram/nova-3",
      "openai:gpt-4o-mini-transcribe",
      "openai:whisper-1",
      "groq:whisper-large-v3-turbo",
      "groq:whisper-large-v3",
    ]);

    const tts = listTtsModels(cfgs, () => true, catalog);
    expect(tts.map((m) => m.ref)).toEqual([
      "openrouter:openai/gpt-4o-mini-tts",
      "openrouter:elevenlabs/eleven-v3",
      "openai:gpt-4o-mini-tts",
      "openai:tts-1",
      "openai:tts-1-hd",
    ]);
  });

  it("resolves speech targets only when preferredRef is set and keyed", () => {
    expect(pickSpeechTarget(cfgs, () => true, catalog, null)).toBeNull();
    const t = pickSpeechTarget(cfgs, (id) => id === "openrouter", catalog, "openrouter:elevenlabs/eleven-v3");
    expect(t).toEqual({
      providerId: "openrouter",
      url: "https://openrouter.ai/api/v1/audio/speech",
      model: "elevenlabs/eleven-v3",
      ref: "openrouter:elevenlabs/eleven-v3",
      label: "OpenRouter",
    });
    expect(pickSpeechTarget(cfgs, (id) => id === "groq", catalog, "openai:tts-1")).toBeNull();
  });

  it("strips code fences and markdown formatting for natural speech", () => {
    const md = [
      "# Summary",
      "",
      "Here is **bold**, _italic_, and `inlineCode`.",
      "",
      "```ts",
      "const secret = 42;",
      "```",
      "",
      "- Visit [RouterChat](https://example.com/docs) for details",
      "> Important quote",
    ].join("\n");
    const spoken = stripMarkdownForSpeech(md);
    expect(spoken).not.toContain("```");
    expect(spoken).not.toContain("const secret");
    expect(spoken).not.toContain("https://example.com");
    expect(spoken).not.toContain("**");
    expect(spoken).not.toContain("#");
    expect(spoken).toContain("Summary");
    expect(spoken).toContain("bold");
    expect(spoken).toContain("inlineCode");
    expect(spoken).toContain("RouterChat");
    expect(spoken).toContain("Important quote");
  });
});

/* ───────────────────────── 9-modality ModelPicker filtering */

describe("modelFilter / rank.ts — all 9 OpenRouter modality facets", () => {
  const catalog: ModelInfo[] = [
    model("openrouter:anthropic/claude-sonnet-4.5", ["text"], { name: "Claude Sonnet 4.5" }),
    model("openrouter:google/gemini-2.5-flash-image", ["text", "image"], { name: "Gemini Flash Image" }),
    model("openrouter:google/veo-3", ["video"], { name: "Veo 3" }),
    model("openrouter:openai/gpt-4o-mini-tts", ["speech"], { name: "GPT-4o Mini TTS" }),
    model("openrouter:openrouter/decisions-v1", ["decisions"], { name: "Decisions Evaluator" }),
    model("openrouter:openai/text-embedding-3-large", ["embeddings"], { name: "Text Embedding 3 Large" }),
    model("openrouter:cohere/rerank-3.5", ["rerank"], { name: "Cohere Rerank 3.5" }),
    model("openrouter:openai/whisper-1", ["transcription"], { name: "Whisper v1" }),
    model("openrouter:openai/gpt-4o-audio-preview", ["text", "audio"], { name: "GPT-4o Audio" }),
  ];

  it("defines All plus all 9 OpenRouter modalities", () => {
    expect(MODALITY_TABS.map((t) => t.id)).toEqual([
      "all",
      "text",
      "image",
      "video",
      "speech",
      "decisions",
      "embeddings",
      "rerank",
      "transcription",
      "audio",
    ]);
  });

  it("computes live counts per modality", () => {
    const c = modalityCounts(catalog);
    expect(c).toEqual({
      all: 9,
      text: 3,
      image: 1,
      video: 1,
      speech: 1,
      decisions: 1,
      embeddings: 1,
      rerank: 1,
      transcription: 1,
      audio: 1,
    });
  });

  it("filters accurately for every single modality facet", () => {
    const expected: Record<ModalityFacet, string[]> = {
      all: catalog.map((m) => m.id),
      text: ["anthropic/claude-sonnet-4.5", "google/gemini-2.5-flash-image", "openai/gpt-4o-audio-preview"],
      image: ["google/gemini-2.5-flash-image"],
      video: ["google/veo-3"],
      speech: ["openai/gpt-4o-mini-tts"],
      decisions: ["openrouter/decisions-v1"],
      embeddings: ["openai/text-embedding-3-large"],
      rerank: ["cohere/rerank-3.5"],
      transcription: ["openai/whisper-1"],
      audio: ["openai/gpt-4o-audio-preview"],
    };

    for (const [mod, ids] of Object.entries(expected) as [ModalityFacet, string[]][]) {
      const res = filterModels(catalog, { ...EMPTY_FILTER, modality: mod }, { providerIds: ["openrouter"] });
      expect(res.models.map((m) => m.id)).toEqual(ids);
    }
    expect(matchesModality(catalog[0], undefined)).toBe(true);
  });

  it("produces crisp compact badges for non-text output modalities only", () => {
    expect(modelModalityBadges(catalog[0])).toEqual([]);
    expect(modelModalityBadges(catalog[1]).map((b) => b.label)).toEqual(["Image"]);
    expect(modelModalityBadges(catalog[2]).map((b) => b.label)).toEqual(["Video"]);
    expect(modelModalityBadges(catalog[3]).map((b) => b.label)).toEqual(["Speech"]);
    expect(modelModalityBadges(catalog[4]).map((b) => b.label)).toEqual(["Decisions"]);
    expect(modelModalityBadges(catalog[5]).map((b) => b.label)).toEqual(["Embed"]);
    expect(modelModalityBadges(catalog[6]).map((b) => b.label)).toEqual(["Rerank"]);
    expect(modelModalityBadges(catalog[7]).map((b) => b.label)).toEqual(["STT"]);
    expect(modelModalityBadges(catalog[8]).map((b) => b.label)).toEqual(["Audio"]);
  });
});

/* ───────────────────────── Video & Audio attachments */

describe("attach.ts video and audio attachment support", () => {
  it("recognizes video/* and common video extensions (.mp4, .webm, .mov, .mkv, .m4v)", () => {
    for (const name of ["clip.mp4", "demo.webm", "shoot.mov", "movie.mkv", "short.m4v"]) {
      expect(isVideoFile({ name, type: "" })).toBe(true);
    }
    expect(isVideoFile({ name: "voice.webm", type: "audio/webm" })).toBe(false);
    expect(isAudioFile({ name: "voice.webm", type: "audio/webm" })).toBe(true);
    expect(isAudioFile({ name: "mix.wav", type: "" })).toBe(true);
    expect(inferVideoMime("shoot.mov", "")).toBe("video/quicktime");
    expect(inferVideoMime("movie.mkv", "")).toBe("video/x-matroska");
    expect(inferAudioMime("mix.flac", "")).toBe("audio/flac");
  });

  it("converts video files to kind:'video' attachments and recorded blobs to kind:'audio'", async () => {
    const vid = new File([new Uint8Array([0, 1, 2, 3])], "clip.mp4", { type: "video/mp4" });
    const att = await fileToComposerAttachment(vid);
    expect(att.kind).toBe("video");
    expect(att.mime).toBe("video/mp4");
    expect(att.name).toBe("clip.mp4");
    expect(att.dataUrl?.startsWith("data:video/mp4;base64,")).toBe(true);

    const noMimeVid = new File([new Uint8Array([4, 5])], "take.mov", { type: "" });
    const att2 = await fileToComposerAttachment(noMimeVid);
    expect(att2.kind).toBe("video");
    expect(att2.mime).toBe("video/quicktime");

    const recBlob = new Blob([new Uint8Array([10, 20, 30])], { type: "audio/webm;codecs=opus" });
    const pending = await audioBlobToPending(recBlob);
    expect(pending.att.kind).toBe("audio");
    expect(pending.att.mime).toBe("audio/webm");
    expect(pending.att.name).toBe("recording.webm");
    expect(pending.att.dataUrl?.startsWith("data:audio/webm")).toBe(true);
  });
});

/* ───────────────────────── Modality logic & DecisionRubric presets */

describe("modality helpers, DecisionRubric presets, and Rerank bulk split", () => {
  it("provides all 4 built-in Decisions rubric presets with expected structure", () => {
    expect(DECISION_PRESETS.map((p) => p.id)).toEqual(["audio-mix", "content-quality", "code-review", "yes-no"]);

    const audioMix = cloneDecisionPreset("audio-mix");
    expect(Object.keys(audioMix.questions)).toEqual([
      "overall_quality",
      "low_end_balance",
      "vocal_clarity",
      "ready_for_mastering",
      "biggest_issue",
    ]);
    expect(audioMix.questions.overall_quality.type).toBe("score");
    if (audioMix.questions.overall_quality.type === "score") {
      expect(audioMix.questions.overall_quality.criteria).toHaveLength(6); // 0–5
    }
    if (audioMix.questions.low_end_balance.type === "score") {
      expect(audioMix.questions.low_end_balance.criteria).toHaveLength(4); // 0–3
    }
    expect(audioMix.questions.ready_for_mastering.type).toBe("noul");
    expect(audioMix.questions.biggest_issue.type).toBe("choice");
    if (audioMix.questions.biggest_issue.type === "choice") {
      expect(Object.keys(audioMix.questions.biggest_issue.criteria)).toHaveLength(6);
    }

    const content = cloneDecisionPreset("content-quality");
    expect(Object.keys(content.questions)).toEqual(["clarity", "tone", "ready_to_publish"]);

    const code = cloneDecisionPreset("code-review");
    expect(Object.keys(code.questions)).toEqual(["correctness", "maintainability", "safe_to_merge", "primary_risk"]);

    const yesNo = cloneDecisionPreset("yes-no");
    expect(Object.keys(yesNo.questions)).toEqual(["passes"]);
    expect(yesNo.questions.passes.type).toBe("noul");
  });

  it("validates and parses custom rubric JSON", () => {
    const ok = parseRubricJson(JSON.stringify({ quality: { type: "score", instructions: "Rate", criteria: ["Bad", "Good"] }, ok: { type: "noul", instructions: "Pass?" } }));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(Object.keys(ok.questions)).toEqual(["quality", "ok"]);

    const bad = parseRubricJson("{bad json");
    expect(bad.ok).toBe(false);

    const badType = parseRubricJson(JSON.stringify({ x: { type: "unknown", instructions: "nope" } }));
    expect(badType.ok).toBe(false);
  });

  it("detects primary modality, smart placeholders, and updates speech/video/audio params", () => {
    const speechModel = model("openrouter:openai/tts-1", ["speech"]);
    const videoModel = model("openrouter:google/veo-3", ["video"]);
    const audioChat = model("openrouter:openai/gpt-4o-audio", ["text", "audio"]);
    const textChat = model("openrouter:openai/gpt-5", ["text"]);

    expect(primaryModalityOf(speechModel)).toBe("speech");
    expect(primaryModalityOf(videoModel)).toBe("video");
    expect(primaryModalityOf(audioChat)).toBe("audio");
    expect(supportsAudioReply(audioChat)).toBe(true);
    expect(supportsAudioReply(textChat)).toBe(false);
    expect(primaryModalityOf(textChat, true)).toBe("decisions");
    expect(modalityPlaceholder("rerank", "Cohere")).toContain("rank");
    expect(modalityPlaceholder("speech", "TTS")).toContain("synthesize");

    let p = emptyParams();
    p = writeSpeechParam(p, "voice", "nova");
    p = writeSpeechParam(p, "format", "wav");
    p = writeSpeechParam(p, "speed", 1.25);
    expect(readSpeechParams(p)).toEqual({ voice: "nova", format: "wav", speed: 1.25 });

    let vp = emptyParams();
    vp = writeVideoParam(vp, "duration", "8");
    vp = writeVideoParam(vp, "resolution", "1080p");
    vp = writeVideoParam(vp, "aspectRatio", "9:16");
    expect(readVideoParams(vp)).toEqual({ duration: "8", resolution: "1080p", aspectRatio: "9:16" });

    let ap = emptyParams();
    expect(isAudioReplyMode(ap)).toBe(false);
    ap = writeAudioReplyMode(ap, true);
    ap = writeAudioVoice(ap, "coral");
    expect(isAudioReplyMode(ap)).toBe(true);
    expect(readAudioVoice(ap)).toBe("coral");
    expect(ap.values.modalities).toEqual(["text", "audio"]);
  });

  it("splits bulk-pasted rerank documents by blank lines", () => {
    expect(splitBulkDocs("Doc one\nline two\n\nDoc two\n\n\n  Doc three  ")).toEqual([
      "Doc one\nline two",
      "Doc two",
      "Doc three",
    ]);
  });
});
