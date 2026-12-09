import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatMessage, Modality, ModelInfo, ParamState, StreamDelta } from "../../../core/types";
import { defaultParamState } from "../../../params/state";
import { PARAM_BY_KEY } from "../../../params/schema";
import { supportFor } from "../../../params/support";
import { buildChatRequest, collectParams } from "../../canonical";
import { makeContext } from "../../context";
import { DEF_BY_KIND } from "../../defs";
import { refineGemini } from "../../defs/google";
import { chooseOpenRouterDialect, listOpenRouterModels, openrouterDef } from "../../defs/openrouter";
import { providers, resetProviders } from "../../index";
import { setSecretBackend, tauriSecrets } from "../../keys";
import { capsFromOpenRouterEntry, defaultCaps, makeModel } from "../../models";
import { setDeps } from "../../runtime";
import { setNetBackend, tauriBackend, type NetRequest } from "../../transport";
import { ProviderError, type ChatRequest, type RunModelArgs } from "../../types";
import { fakeDeps, fakeNet, fakeSecrets, json } from "../../__tests__/helpers";
import { base64ToBytes, bytesToBase64 } from "../_media";
import { DEFAULT_DECISION_QUESTIONS, decisionsAdapter, resolveDecisionsUrl } from "../decisions";
import { embeddingsAdapter } from "../embeddings";
import { GeminiParser, geminiAdapter } from "../gemini";
import { imageAdapter } from "../image";
import { OpenAIChatParser, openaiChatAdapter, toChatMessages } from "../openai-chat";
import { rerankAdapter } from "../rerank";
import { speechAdapter } from "../speech";
import { transcriptionAdapter } from "../transcription";
import { setVideoPollIntervalMs, videoAdapter } from "../video";

let seq = 0;
function msg(p: Partial<ChatMessage> & Pick<ChatMessage, "role">): ChatMessage {
  seq++;
  return { id: `m${seq}`, convId: "c-mod", parentId: null, seq, content: "", createdAt: 0, ...p };
}

function makeReq(p: Partial<ChatRequest> = {}): ChatRequest {
  const providerId = p.providerId ?? "openrouter";
  const modelId = p.modelId ?? "test/model";
  return {
    ref: `${providerId}:${modelId}`,
    providerId,
    modelId,
    model: undefined,
    dialect: "openai-chat",
    system: "",
    messages: [],
    tools: [],
    params: {},
    passthrough: {},
    extraBody: {},
    stream: false,
    dropped: [],
    ...p,
  };
}

function modelWithOutput(output: Modality[], input: Modality[] = ["text"], id = "vendor/mod"): ModelInfo {
  return makeModel(
    { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true },
    openrouterDef,
    id,
    {
      caps: { ...defaultCaps(), input, output, params: ["temperature"], source: "provider" },
      architecture: { input_modalities: input, output_modalities: output },
    },
  );
}

function paramState(enabled: Record<string, unknown>): ParamState {
  const s = defaultParamState();
  for (const [k, v] of Object.entries(enabled)) {
    s.enabled[k] = true;
    s.values[k] = v;
  }
  return s;
}

const OR_CTX = makeContext({ id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true }, DEF_BY_KIND.openrouter);
const OAI_CTX = makeContext({ id: "openai", kind: "openai", label: "OpenAI", enabled: true }, DEF_BY_KIND.openai);
const GEM_CTX = makeContext({ id: "google", kind: "google", label: "Google Gemini", enabled: true }, DEF_BY_KIND.google);

beforeEach(() => {
  resetProviders();
  setDeps(
    fakeDeps({
      providers: [
        { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true },
        { id: "openai", kind: "openai", label: "OpenAI", enabled: true },
        { id: "groq", kind: "groq", label: "Groq", enabled: true },
        { id: "google", kind: "google", label: "Google Gemini", enabled: true },
      ],
    }).deps,
  );
  setSecretBackend(fakeSecrets({ openrouter: "sk-or", openai: "sk-oai", groq: "sk-groq" }));
});

afterEach(() => {
  resetProviders();
  setNetBackend(tauriBackend);
  setSecretBackend(tauriSecrets);
  setVideoPollIntervalMs(4000);
});

describe("OpenRouter catalog & modality routing", () => {
  it("parses all 11 modalities and populates modality canonical params", () => {
    const audioCaps = capsFromOpenRouterEntry({
      supported_parameters: ["temperature"],
      architecture: { input_modalities: ["text", "audio", "video"], output_modalities: ["text", "audio"] },
    });
    expect(audioCaps.input).toEqual(["text", "audio", "video"]);
    expect(audioCaps.output).toEqual(["text", "audio"]);
    expect(audioCaps.params).toEqual(expect.arrayContaining(["temperature", "modalities", "audio"]));

    const speechCaps = capsFromOpenRouterEntry({
      supported_parameters: ["max_tokens"],
      architecture: { input_modalities: ["text"], output_modalities: ["speech"] },
    });
    expect(speechCaps.output).toEqual(["speech"]);
    expect(speechCaps.params).toContain("speech");

    const videoCaps = capsFromOpenRouterEntry({
      supported_parameters: ["max_tokens"],
      architecture: { input_modalities: ["text", "image"], output_modalities: ["video"] },
    });
    expect(videoCaps.output).toEqual(["video"]);
    expect(videoCaps.params).toContain("videoConfig");

    const rerankCaps = capsFromOpenRouterEntry({
      supported_parameters: ["max_tokens"],
      architecture: { input_modalities: ["text"], output_modalities: ["rerank"] },
    });
    expect(rerankCaps.output).toEqual(["rerank"]);
    expect(rerankCaps.params).toContain("rerankTopN");

    const embCaps = capsFromOpenRouterEntry({
      supported_parameters: ["max_tokens"],
      architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] },
    });
    expect(embCaps.output).toEqual(["embeddings"]);
    expect(embCaps.params).toContain("embeddingDimensions");

    const decCaps = capsFromOpenRouterEntry({
      architecture: { input_modalities: ["text", "image"], output_modalities: ["decisions"] },
    });
    expect(decCaps.output).toEqual(["decisions"]);

    const sttCaps = capsFromOpenRouterEntry({
      architecture: { input_modalities: ["audio"], output_modalities: ["transcription"] },
    });
    expect(sttCaps.input).toEqual(["audio"]);
    expect(sttCaps.output).toEqual(["transcription"]);
  });

  it("fetches /models?output_modalities=all, merges missing sub-catalogs deduplicated, and ignores sub-catalog failures", async () => {
    const seenUrls: string[] = [];
    const net = fakeNet((req: NetRequest) => {
      seenUrls.push(req.url);
      const u = new URL(req.url);
      if (u.pathname === "/api/v1/models" && u.search === "?output_modalities=all") {
        return json(200, {
          data: [
            { id: "openai/gpt-4o", name: "GPT-4o", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
            { id: "google/veo-3", name: "Veo 3", architecture: { input_modalities: ["text"], output_modalities: ["video"] } },
          ],
        });
      }
      if (u.pathname === "/api/v1/embeddings/models") {
        return json(200, { data: [{ id: "openai/text-embedding-3-small", name: "Emb Small" }, { id: "openai/gpt-4o", name: "Dup" }] });
      }
      if (u.pathname === "/api/v1/audio/transcriptions/models") {
        return json(200, { data: [{ id: "openai/whisper-1", name: "Whisper" }] });
      }
      // Other sub-catalogs 404 → ignored cleanly
      return json(404, { error: { message: "not found" } });
    });
    setNetBackend(net.backend);

    const models = await listOpenRouterModels(OR_CTX);
    const byId = Object.fromEntries(models.map((m) => [m.id, m]));
    expect(Object.keys(byId).sort()).toEqual(["google/veo-3", "openai/gpt-4o", "openai/text-embedding-3-small", "openai/whisper-1"]);
    expect(byId["google/veo-3"].caps.output).toEqual(["video"]);
    expect(byId["openai/text-embedding-3-small"].caps.output).toEqual(["embeddings"]);
    expect(byId["openai/whisper-1"].caps.output).toEqual(["transcription"]);
    expect(byId["openai/whisper-1"].caps.input).toEqual(["audio"]);
    // /videos/models should NOT be fetched because video was already present in /models?output_modalities=all
    expect(seenUrls.some((u) => u.endsWith("/videos/models"))).toBe(false);
    expect(seenUrls.some((u) => u.endsWith("/embeddings/models"))).toBe(true);
  });

  it("falls back to /models when /models?output_modalities=all fails", async () => {
    const net = fakeNet((req: NetRequest) => {
      const u = new URL(req.url);
      if (u.pathname === "/api/v1/models" && u.search === "?output_modalities=all") return json(400, { error: { message: "unsupported query" } });
      if (u.pathname === "/api/v1/models" && u.search === "") return json(200, { data: [{ id: "openai/gpt-4o", name: "GPT-4o" }] });
      return json(404, { error: { message: "nope" } });
    });
    setNetBackend(net.backend);
    const models = await listOpenRouterModels(OR_CTX);
    expect(models.map((m) => m.id)).toEqual(["openai/gpt-4o"]);
  });

  it("chooseOpenRouterDialect routes each modality correctly", () => {
    const cfg = { id: "openrouter", kind: "openrouter" as const, label: "OpenRouter", enabled: true };
    expect(chooseOpenRouterDialect(modelWithOutput(["decisions"]), cfg)).toBe("decisions");
    expect(chooseOpenRouterDialect(modelWithOutput(["rerank"]), cfg)).toBe("rerank");
    expect(chooseOpenRouterDialect(modelWithOutput(["embeddings"]), cfg)).toBe("embeddings");
    expect(chooseOpenRouterDialect(modelWithOutput(["transcription"], ["audio"]), cfg)).toBe("transcription");
    expect(chooseOpenRouterDialect(modelWithOutput(["speech"]), cfg)).toBe("speech");
    expect(chooseOpenRouterDialect(modelWithOutput(["video"]), cfg)).toBe("video");
    expect(chooseOpenRouterDialect(modelWithOutput(["image"]), cfg)).toBe("image");
    // Multimodal text+image / text+audio / text+video stay on openai-chat
    expect(chooseOpenRouterDialect(modelWithOutput(["text", "image"]), cfg)).toBe("openai-chat");
    expect(chooseOpenRouterDialect(modelWithOutput(["text", "audio"]), cfg)).toBe("openai-chat");
    expect(chooseOpenRouterDialect(modelWithOutput(["text", "video"]), cfg)).toBe("openai-chat");
    expect(chooseOpenRouterDialect(undefined, cfg)).toBe("openai-chat");
  });

  it("refineGemini tags audio output on audio-capable Gemini models", () => {
    const base = makeModel({ id: "google", kind: "google", label: "Google", enabled: true }, DEF_BY_KIND.google, "gemini-2.5-flash-native-audio");
    const refined = refineGemini(base);
    expect(refined.caps.output).toContain("audio");
    expect(refined.caps.input).toContain("video");
  });
});

describe("Params schema & collectParams for new modalities", () => {
  it("maps audio, speech, videoConfig, rerankTopN, and embeddingDimensions without dropping ungated params", () => {
    const audioModel = modelWithOutput(["text", "audio"]);
    const audioRes = collectParams(paramState({ "audio.voice": "nova", "audio.format": "mp3" }), "openrouter", audioModel);
    expect(audioRes.params.audio).toEqual({ voice: "nova", format: "mp3" });
    expect(audioRes.dropped).toEqual([]);
    expect(supportFor(PARAM_BY_KEY["audio.voice"], audioModel, null, "openrouter").level).toBe("yes");
    expect(supportFor(PARAM_BY_KEY["speech.voice"], audioModel, null, "openrouter").level).toBe("no");

    const speechModel = modelWithOutput(["speech"]);
    const speechRes = collectParams(paramState({ "speech.voice": "coral", "speech.format": "wav", "speech.speed": 1.25 }), "openrouter", speechModel);
    expect(speechRes.params.speech).toEqual({ voice: "coral", format: "wav", speed: 1.25 });
    expect(speechRes.dropped).toEqual([]);

    const videoModel = modelWithOutput(["video"]);
    const videoRes = collectParams(
      paramState({ "video_config.duration": "8", "video_config.resolution": "1080p", "video_config.aspect_ratio": "9:16" }),
      "openrouter",
      videoModel,
    );
    expect(videoRes.params.videoConfig).toEqual({ duration: 8, resolution: "1080p", aspectRatio: "9:16" });
    expect(videoRes.dropped).toEqual([]);

    const rerankModel = modelWithOutput(["rerank"]);
    const rerankRes = collectParams(paramState({ "rerank.top_n": 5 }), "openrouter", rerankModel);
    expect(rerankRes.params.rerankTopN).toBe(5);
    expect(rerankRes.dropped).toEqual([]);

    const embModel = modelWithOutput(["embeddings"]);
    const embRes = collectParams(paramState({ "embeddings.dimensions": 512 }), "openrouter", embModel);
    expect(embRes.params.embeddingDimensions).toBe(512);
    expect(embRes.dropped).toEqual([]);
  });

  it("drops modality-specific params when model does not output that modality", () => {
    const textOnly = modelWithOutput(["text"]);
    const res = collectParams(paramState({ "speech.voice": "nova", "rerank.top_n": 3 }), "openrouter", textOnly);
    expect(res.params.speech).toBeUndefined();
    expect(res.params.rerankTopN).toBeUndefined();
    expect(res.dropped.map((d) => d.key)).toEqual(["speech.voice", "rerank.top_n"]);
  });
});

describe("decisions dialect", () => {
  it("resolves /api/alpha/decisions cleanly across default and custom proxy URLs", () => {
    expect(resolveDecisionsUrl(OR_CTX)).toBe("https://openrouter.ai/api/alpha/decisions");
    const proxyCtx = makeContext({ id: "openrouter", kind: "openrouter", label: "OR", enabled: true, baseUrl: "https://proxy.local/api/v1" }, DEF_BY_KIND.openrouter);
    expect(resolveDecisionsUrl(proxyCtx)).toBe("https://proxy.local/api/alpha/decisions");
    const rootCtx = makeContext({ id: "openrouter", kind: "openrouter", label: "OR", enabled: true, baseUrl: "https://proxy.local" }, DEF_BY_KIND.openrouter);
    expect(resolveDecisionsUrl(rootCtx)).toBe("https://proxy.local/alpha/decisions");
  });

  it("builds state with multimodal attachments + default/custom questions and parses answers", () => {
    const req = makeReq({
      dialect: "decisions",
      modelId: "openai/gpt-4o-mini",
      system: "Evaluate customer support quality.",
      messages: [
        msg({
          role: "user",
          content: "Review this response",
          attachments: [
            { id: "a1", kind: "image", name: "shot.png", mime: "image/png", size: 4, dataUrl: "data:image/png;base64,AAAA" },
            { id: "a2", kind: "audio", name: "clip.mp3", mime: "audio/mpeg", size: 4, dataUrl: "data:audio/mpeg;base64,BBBB" },
            { id: "a3", kind: "video", name: "demo.mp4", mime: "video/mp4", size: 4, dataUrl: "data:video/mp4;base64,CCCC" },
          ],
        }),
      ],
    });
    const wire = decisionsAdapter.buildRequest(req, OR_CTX);
    expect(wire.url).toBe("https://openrouter.ai/api/alpha/decisions");
    const body = JSON.parse(wire.body!);
    expect(body.questions).toEqual(DEFAULT_DECISION_QUESTIONS);
    expect(body.state).toEqual([
      { type: "text", text: "Evaluate customer support quality." },
      { type: "text", text: "Review this response" },
      { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
      { type: "input_audio", input_audio: { data: "BBBB", format: "mp3" } },
      { type: "video_url", video_url: { url: "data:video/mp4;base64,CCCC" } },
    ]);

    const outs = decisionsAdapter.parseResponse(
      {
        id: "dec-1",
        model: "openai/gpt-4o-mini",
        provider: "OpenAI",
        answers: {
          overall_quality: { type: "score", score: 4, confidence: 0.91 },
          passes_check: { type: "noul", noul: 0.95 },
        },
        usage: { prompt_tokens: 40, completion_tokens: 10, cost: 0.0002 },
      },
      req,
    );
    expect(outs).toContainEqual({
      delta: {
        decision: {
          id: "dec-1",
          model: "openai/gpt-4o-mini",
          provider: "OpenAI",
          answers: {
            overall_quality: { type: "score", score: 4, confidence: 0.91 },
            passes_check: { type: "noul", noul: 0.95 },
          },
          questions: DEFAULT_DECISION_QUESTIONS,
        },
      },
    });
    expect(outs).toContainEqual({
      meta: { model: "openai/gpt-4o-mini", provider: "OpenAI", generationId: "dec-1", promptTokens: 40, completionTokens: 10, cost: 0.0002 },
    });
  });

  it("buildChatRequest routes to decisions and disables streaming when decisionQuestions is provided", () => {
    const req = buildChatRequest({
      ref: "openrouter:openai/gpt-4o-mini",
      system: "",
      messages: [msg({ role: "user", content: "Check" })],
      params: defaultParamState(),
      webSearch: false,
      tools: [],
      decisionQuestions: { safe: { type: "noul", instructions: "Is it safe?" } },
    });
    expect(req.dialect).toBe("decisions");
    expect(req.stream).toBe(false);
  });
});

describe("speech dialect", () => {
  it("handles binary MP3 audio and wraps PCM responses into valid 24kHz 16-bit mono WAV", async () => {
    // 1. Binary MP3 via runModel
    const mp3Net = fakeNet(() => ({ status: 200, body: "ID3fake-mp3-bytes", headers: [["content-type", "audio/mpeg"]] }));
    setNetBackend(mp3Net.backend);
    const req = makeReq({
      dialect: "speech",
      modelId: "openai/gpt-4o-mini-tts",
      messages: [msg({ role: "user", content: "Hello speaker" })],
      params: { speech: { voice: "nova", format: "mp3", speed: 1.2 } },
    });
    const deltas: StreamDelta[] = [];
    await providers.runModel({ request: req, signal: new AbortController().signal, onDelta: (d) => deltas.push(d), onMeta: () => undefined });
    expect(mp3Net.requests[0].url).toBe("https://openrouter.ai/api/v1/audio/speech");
    expect(JSON.parse(mp3Net.requests[0].body!)).toEqual({
      model: "openai/gpt-4o-mini-tts",
      input: "Hello speaker",
      voice: "nova",
      response_format: "mp3",
      speed: 1.2,
    });
    expect(deltas[0].audio).toEqual([{ ref: `data:audio/mpeg;base64,${btoa("ID3fake-mp3-bytes")}`, mime: "audio/mpeg", transcript: "Hello speaker" }]);

    // 2. Binary PCM → WAV wrapper
    const pcmBytes = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
    const pcmStr = String.fromCharCode(...pcmBytes);
    setNetBackend(fakeNet(() => ({ status: 200, body: pcmStr, headers: [["content-type", "audio/pcm"]] })).backend);
    const pcmDeltas: StreamDelta[] = [];
    const pcmReq = makeReq({
      dialect: "speech",
      modelId: "openai/tts-1",
      messages: [msg({ role: "user", content: "PCM test" })],
      params: { speech: { voice: "alloy", format: "pcm" } },
    });
    await providers.runModel({ request: pcmReq, signal: new AbortController().signal, onDelta: (d) => pcmDeltas.push(d), onMeta: () => undefined });
    const wavClip = pcmDeltas[0].audio![0];
    expect(wavClip.mime).toBe("audio/wav");
    expect(wavClip.ref.startsWith("data:audio/wav;base64,")).toBe(true);
    const wavBytes = base64ToBytes(wavClip.ref.split(",")[1]);
    expect(wavBytes.length).toBe(44 + pcmBytes.length);
    expect(String.fromCharCode(...wavBytes.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wavBytes.slice(8, 12))).toBe("WAVE");
    const dv = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength);
    expect(dv.getUint32(24, true)).toBe(24000);
    expect(dv.getUint16(22, true)).toBe(1);
    expect(dv.getUint16(34, true)).toBe(16);
    expect(dv.getUint32(40, true)).toBe(pcmBytes.length);

    // 3. JSON URL response
    setNetBackend(
      fakeNet(() => json(200, { url: "https://cdn.example/speech.mp3", model: "openai/tts-1", usage: { prompt_tokens: 5, cost: 0.001 } }, [["content-type", "application/json"]])).backend,
    );
    const jsonDeltas: StreamDelta[] = [];
    await providers.runModel({ request: req, signal: new AbortController().signal, onDelta: (d) => jsonDeltas.push(d), onMeta: () => undefined });
    expect(jsonDeltas[0].audio?.[0]).toEqual({ ref: "https://cdn.example/speech.mp3", mime: "audio/mpeg", transcript: "Hello speaker" });
  });

  it("throws invalid_request when input is empty", () => {
    expect(() => speechAdapter.buildRequest(makeReq({ dialect: "speech", messages: [msg({ role: "user", content: "   " })] }), OR_CTX)).toThrow(ProviderError);
  });
});

describe("transcription dialect", () => {
  it("throws a clear error when no audio attachment is provided", () => {
    const req = makeReq({ dialect: "transcription", modelId: "openai/whisper-1", messages: [msg({ role: "user", content: "Transcribe this" })] });
    expect(() => transcriptionAdapter.buildRequest(req, OR_CTX)).toThrow(/Attach or record an audio file to transcribe/);
  });

  it("sends JSON on OpenRouter and multipart/form-data on OpenAI, parsing text + usage", async () => {
    const audioAtt = { id: "a1", kind: "audio" as const, name: "voice.wav", mime: "audio/wav", size: 4, dataUrl: `data:audio/wav;base64,${btoa("RIFF")}` };

    // OpenRouter JSON
    const orNet = fakeNet(() => json(200, { text: "Hello from audio", usage: { prompt_tokens: 15, cost: 0.0005 } }));
    setNetBackend(orNet.backend);
    const orReq = makeReq({
      dialect: "transcription",
      providerId: "openrouter",
      modelId: "openai/whisper-1",
      messages: [msg({ role: "user", content: "English hint", attachments: [audioAtt] })],
    });
    const orDeltas: StreamDelta[] = [];
    const orMetas: Record<string, unknown>[] = [];
    await providers.runModel({
      request: orReq,
      signal: new AbortController().signal,
      onDelta: (d) => orDeltas.push(d),
      onMeta: (m) => orMetas.push(m as Record<string, unknown>),
    });
    expect(JSON.parse(orNet.requests[0].body!)).toEqual({
      model: "openai/whisper-1",
      file: audioAtt.dataUrl,
      response_format: "json",
      prompt: "English hint",
    });
    expect(orDeltas).toEqual([{ content: "Hello from audio" }]);
    expect(orMetas.some((m) => m.cost === 0.0005 && m.promptTokens === 15)).toBe(true);

    // OpenAI multipart/form-data
    const oaiReq = makeReq({
      dialect: "transcription",
      providerId: "openai",
      modelId: "whisper-1",
      messages: [msg({ role: "user", content: "Hint", attachments: [audioAtt] })],
    });
    const oaiWire = transcriptionAdapter.buildRequest(oaiReq, OAI_CTX);
    expect(oaiWire.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(oaiWire.headers["Content-Type"]).toMatch(/^multipart\/form-data; boundary=/);
    expect(oaiWire.body).toBeUndefined();
    expect(oaiWire.bodyBase64).toBeTruthy();
    const decoded = new TextDecoder().decode(base64ToBytes(oaiWire.bodyBase64!));
    expect(decoded).toContain('name="file"; filename="voice.wav"');
    expect(decoded).toContain("Content-Type: audio/wav");
    expect(decoded).toContain("RIFF");
    expect(decoded).toContain('name="model"\r\n\r\nwhisper-1');
    expect(decoded).toContain('name="prompt"\r\n\r\nHint');
  });
});

describe("embeddings dialect", () => {
  it("splits multi-block inputs + text attachments, sends dimensions, and parses vectors", () => {
    const req = makeReq({
      dialect: "embeddings",
      modelId: "openai/text-embedding-3-small",
      params: { embeddingDimensions: 3 },
      messages: [
        msg({
          role: "user",
          content: "First doc\n---\nSecond doc",
          attachments: [{ id: "t1", kind: "text", name: "note.txt", mime: "text/plain", size: 9, text: "Third doc" }],
        }),
      ],
    });
    const wire = embeddingsAdapter.buildRequest(req, OR_CTX);
    expect(wire.url).toBe("https://openrouter.ai/api/v1/embeddings");
    expect(JSON.parse(wire.body!)).toEqual({
      model: "openai/text-embedding-3-small",
      input: ["First doc", "Second doc", "Third doc"],
      dimensions: 3,
    });

    const outs = embeddingsAdapter.parseResponse(
      {
        model: "openai/text-embedding-3-small",
        provider: "OpenAI",
        data: [
          { index: 1, embedding: [0.4, 0.5, 0.6] },
          { index: 0, embedding: [0.1, 0.2, 0.3] },
          { index: 2, embedding: [0.7, 0.8, 0.9] },
        ],
        usage: { prompt_tokens: 9, total_tokens: 9, cost: 0.00001 },
      },
      req,
    );
    expect(outs[0]).toEqual({
      delta: {
        embedding: {
          model: "openai/text-embedding-3-small",
          provider: "OpenAI",
          dimensions: 3,
          items: [
            { index: 0, input: "First doc", vector: [0.1, 0.2, 0.3] },
            { index: 1, input: "Second doc", vector: [0.4, 0.5, 0.6] },
            { index: 2, input: "Third doc", vector: [0.7, 0.8, 0.9] },
          ],
        },
      },
    });
    expect(outs[1]).toEqual({
      meta: { model: "openai/text-embedding-3-small", provider: "OpenAI", promptTokens: 9, cost: 0.00001 },
    });
  });

  it("sends a single string when input is a single paragraph", () => {
    const req = makeReq({ dialect: "embeddings", modelId: "m", messages: [msg({ role: "user", content: "Single line" })] });
    expect(JSON.parse(embeddingsAdapter.buildRequest(req, OR_CTX).body!).input).toBe("Single line");
  });
});

describe("rerank dialect", () => {
  it("extracts query + documents from rerankDocs, text attachments, or block splits and normalizes results", () => {
    // 1. From block splits
    const splitReq = makeReq({
      dialect: "rerank",
      modelId: "cohere/rerank-v3.5",
      params: { rerankTopN: 2 },
      messages: [msg({ role: "user", content: "What is Rust?\n\nRust is a systems language.\n\nBananas are yellow." })],
    });
    const wire = rerankAdapter.buildRequest(splitReq, OR_CTX);
    expect(wire.url).toBe("https://openrouter.ai/api/v1/rerank");
    expect(JSON.parse(wire.body!)).toEqual({
      model: "cohere/rerank-v3.5",
      query: "What is Rust?",
      documents: ["Rust is a systems language.", "Bananas are yellow."],
      top_n: 2,
    });

    const outs = rerankAdapter.parseResponse(
      {
        id: "rr-1",
        model: "cohere/rerank-v3.5",
        provider: "Cohere",
        results: [
          { index: 0, relevance_score: 0.98, document: { text: "Rust is a systems language." } },
          { index: 1, relevance_score: 0.02, document: "Bananas are yellow." },
        ],
        usage: { prompt_tokens: 20, cost: 0.001 },
      },
      splitReq,
    );
    expect(outs[0]).toEqual({
      delta: {
        rerank: {
          id: "rr-1",
          model: "cohere/rerank-v3.5",
          provider: "Cohere",
          query: "What is Rust?",
          results: [
            { index: 0, relevanceScore: 0.98, document: "Rust is a systems language." },
            { index: 1, relevanceScore: 0.02, document: "Bananas are yellow." },
          ],
        },
      },
    });

    // 2. From rerankDocs
    const docsReq = makeReq({
      dialect: "rerank",
      modelId: "cohere/rerank-v3.5",
      params: { rerankDocs: ["Doc A", "Doc B"] },
      messages: [msg({ role: "user", content: "Find A" })],
    });
    expect(JSON.parse(rerankAdapter.buildRequest(docsReq, OR_CTX).body!)).toMatchObject({
      query: "Find A",
      documents: ["Doc A", "Doc B"],
    });

    // 3. Throws helpful error when < 1 document
    const badReq = makeReq({ dialect: "rerank", modelId: "cohere/rerank-v3.5", messages: [msg({ role: "user", content: "Only a query" })] });
    expect(() => rerankAdapter.buildRequest(badReq, OR_CTX)).toThrow(/at least one candidate document/i);
  });
});

describe("video dialect", () => {
  it("polls async job until completed, reports progress statuses, and emits videos + usage", async () => {
    setVideoPollIntervalMs(1);
    let pollStep = 0;
    const net = fakeNet((req: NetRequest) => {
      if (req.method === "POST" && req.url === "https://openrouter.ai/api/v1/videos") {
        return json(200, { id: "vid-123", status: "queued", polling_url: "/videos/vid-123" });
      }
      if (req.method === "GET" && req.url === "https://openrouter.ai/api/v1/videos/vid-123") {
        pollStep++;
        if (pollStep === 1) return json(200, { id: "vid-123", status: "in_progress", progress: 45 });
        return json(200, {
          id: "vid-123",
          model: "google/veo-3",
          provider: "Google",
          status: "completed",
          unsigned_urls: ["https://cdn.example/out.mp4"],
          usage: { cost: 0.4 },
        });
      }
      return json(404, { error: { message: "unexpected" } });
    });
    setNetBackend(net.backend);

    const req = makeReq({
      dialect: "video",
      modelId: "google/veo-3",
      params: { videoConfig: { duration: 6, resolution: "1080p", aspectRatio: "16:9" } },
      messages: [
        msg({
          role: "user",
          content: "A soaring drone shot",
          attachments: [{ id: "img1", kind: "image", name: "start.png", mime: "image/png", size: 4, dataUrl: "data:image/png;base64,AAAA" }],
        }),
      ],
    });
    const deltas: StreamDelta[] = [];
    const statuses: string[] = [];
    const metas: Record<string, unknown>[] = [];
    const args: RunModelArgs = {
      request: req,
      signal: new AbortController().signal,
      onDelta: (d) => deltas.push(d),
      onMeta: (m) => metas.push(m as Record<string, unknown>),
      onStatus: (s) => statuses.push(s),
    };
    await providers.runModel(args);

    expect(JSON.parse(net.requests[0].body!)).toEqual({
      model: "google/veo-3",
      prompt: "A soaring drone shot",
      duration: 6,
      resolution: "1080p",
      aspect_ratio: "16:9",
      image_url: "data:image/png;base64,AAAA",
    });
    expect(net.requests[1].auth).toEqual({ providerId: "openrouter", style: { type: "bearer" } });
    expect(statuses).toEqual(["Video generation queued…", "Generating video… 45%"]);
    expect(deltas).toEqual([{ videos: [{ ref: "https://cdn.example/out.mp4", mime: "video/mp4" }] }]);
    expect(metas.some((m) => m.cost === 0.4 && m.generationId === "vid-123")).toBe(true);
  });

  it("emits immediately if POST returns completed video URLs, throws on failed jobs, and aborts cleanly", async () => {
    setVideoPollIntervalMs(500);
    // Immediate completion
    setNetBackend(fakeNet(() => json(200, { status: "completed", urls: ["https://cdn.example/instant.mp4"] })).backend);
    const deltas: StreamDelta[] = [];
    const req = makeReq({ dialect: "video", modelId: "google/veo-3", messages: [msg({ role: "user", content: "Instant" })] });
    await providers.runModel({ request: req, signal: new AbortController().signal, onDelta: (d) => deltas.push(d), onMeta: () => undefined });
    expect(deltas).toEqual([{ videos: [{ ref: "https://cdn.example/instant.mp4", mime: "video/mp4" }] }]);

    // Failed job
    setVideoPollIntervalMs(1);
    setNetBackend(
      fakeNet((r) => (r.method === "POST" ? json(200, { id: "v2", status: "queued" }) : json(200, { id: "v2", status: "failed", error: { message: "Safety blocked" } }))).backend,
    );
    await expect(providers.runModel({ request: req, signal: new AbortController().signal, onDelta: () => undefined, onMeta: () => undefined })).rejects.toThrow(/Safety blocked/);

    // Abort during poll sleep
    setVideoPollIntervalMs(10_000);
    setNetBackend(fakeNet(() => json(200, { id: "v3", status: "queued" })).backend);
    const ctrl = new AbortController();
    const p = providers.runModel({ request: req, signal: ctrl.signal, onDelta: () => undefined, onMeta: () => undefined });
    await Promise.resolve();
    await Promise.resolve();
    ctrl.abort();
    const err = await p.catch((e) => e);
    expect(err.name).toBe("AbortError");
  });
});

describe("image dialect", () => {
  it("builds /images (OpenRouter) and /images/generations (OpenAI) requests and parses both data[] and images[] shapes", () => {
    const req = makeReq({
      dialect: "image",
      modelId: "black-forest-labs/flux-2",
      params: { imageConfig: { aspectRatio: "16:9", imageSize: "2K" } },
      messages: [
        msg({
          role: "user",
          content: "Neon skyline",
          attachments: [{ id: "i1", kind: "image", name: "ref.png", mime: "image/png", size: 4, dataUrl: "data:image/png;base64,AAAA" }],
        }),
      ],
    });
    const orWire = imageAdapter.buildRequest(req, OR_CTX);
    expect(orWire.url).toBe("https://openrouter.ai/api/v1/images");
    expect(JSON.parse(orWire.body!)).toEqual({
      model: "black-forest-labs/flux-2",
      prompt: "Neon skyline",
      aspect_ratio: "16:9",
      resolution: "2K",
      size: "2K",
      input_references: ["data:image/png;base64,AAAA"],
    });

    const oaiWire = imageAdapter.buildRequest({ ...req, providerId: "openai", modelId: "gpt-image-1" }, OAI_CTX);
    expect(oaiWire.url).toBe("https://api.openai.com/v1/images/generations");

    const dataOuts = imageAdapter.parseResponse(
      {
        id: "img-1",
        data: [
          { url: "https://cdn.example/a.png", revised_prompt: "A glowing neon skyline" },
          { b64_json: "iVBORw==" },
        ],
        usage: { prompt_tokens: 12, cost: 0.04 },
      },
      req,
    );
    expect(dataOuts[0]).toEqual({
      delta: {
        images: ["https://cdn.example/a.png", "data:image/png;base64,iVBORw=="],
        content: "A glowing neon skyline",
      },
    });
    expect(dataOuts[1]).toEqual({
      meta: { model: "black-forest-labs/flux-2", generationId: "img-1", promptTokens: 12, cost: 0.04 },
    });

    const imgOuts = imageAdapter.parseResponse({ images: [{ url: "https://cdn.example/b.png" }] }, req);
    expect(imgOuts[0]).toEqual({ delta: { images: ["https://cdn.example/b.png"] } });
  });
});

describe("openai-chat multimodal enhancements (video + audio)", () => {
  it("encodes video attachments as video_url and configures streaming audio with pcm16", () => {
    const req = makeReq({
      dialect: "openai-chat",
      stream: true,
      modelId: "openai/gpt-4o-audio-preview",
      params: { audio: { voice: "coral", format: "mp3" } },
      messages: [
        msg({
          role: "user",
          content: "Describe this clip",
          attachments: [{ id: "v1", kind: "video", name: "clip.mp4", mime: "video/mp4", size: 8, dataUrl: "data:video/mp4;base64,AAAA" }],
        }),
      ],
    });
    const wire = openaiChatAdapter.buildRequest(req, OR_CTX);
    const body = JSON.parse(wire.body!);
    expect(body.modalities).toEqual(["text", "audio"]);
    expect(body.audio).toEqual({ voice: "coral", format: "pcm16" });
    expect(body.messages[0].content).toEqual([
      { type: "text", text: "Describe this clip" },
      { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" } },
    ]);

    // Non-streaming respects requested format
    const nsBody = JSON.parse(openaiChatAdapter.buildRequest({ ...req, stream: false }, OR_CTX).body!);
    expect(nsBody.audio).toEqual({ voice: "coral", format: "mp3" });

    // Direct toChatMessages check
    const msgs = toChatMessages(req, { kind: "openrouter", quirks: DEF_BY_KIND.openrouter.quirks, def: DEF_BY_KIND.openrouter });
    expect(msgs[0].content).toEqual([
      { type: "text", text: "Describe this clip" },
      { type: "video_url", video_url: { url: "data:video/mp4;base64,AAAA" } },
    ]);
  });

  it("accumulates streamed PCM16 delta.audio chunks and emits a valid 44-byte RIFF WAV on end()", () => {
    const p = new OpenAIChatParser(DEF_BY_KIND.openrouter.quirks);
    const chunk1 = new Uint8Array([1, 2, 3, 4]);
    const chunk2 = new Uint8Array([5, 6, 7, 8]);
    const out1 = p.push({
      data: JSON.stringify({
        choices: [{ delta: { audio: { id: "aud_1", expires_at: 999999, transcript: "Hello ", data: bytesToBase64(chunk1) } } }],
      }),
    });
    const out2 = p.push({
      data: JSON.stringify({
        choices: [{ delta: { audio: { transcript: "world!", data: bytesToBase64(chunk2) } }, finish_reason: "stop" }],
      }),
    });
    expect(out1).toContainEqual({ delta: { content: "Hello " } });
    expect(out2).toContainEqual({ delta: { content: "world!" } });

    const endOuts = p.end();
    const audioDelta = endOuts.find((o) => "delta" in o && o.delta.audio);
    expect(audioDelta).toBeDefined();
    const clip = (audioDelta as { delta: StreamDelta }).delta.audio![0];
    expect(clip.mime).toBe("audio/wav");
    expect(clip.transcript).toBe("Hello world!");
    expect(clip.id).toBe("aud_1");
    expect(clip.expiresAt).toBe(999999);
    const wav = base64ToBytes(clip.ref.split(",")[1]);
    expect(wav.length).toBe(44 + 8);
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe("WAVE");
    expect(Array.from(wav.slice(44))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("parseResponse handles message.audio (magic byte detection) and message.videos", () => {
    const mp3B64 = btoa("ID3fake-audio");
    const req = makeReq({ dialect: "openai-chat", stream: false });
    const outs = openaiChatAdapter.parseResponse(
      {
        choices: [
          {
            message: {
              role: "assistant",
              content: null,
              audio: { id: "aud_2", data: mp3B64, transcript: "Spoken text", expires_at: 12345 },
              videos: [{ url: "https://cdn.example/clip.mp4", mime: "video/mp4", duration: 5 }],
            },
            finish_reason: "stop",
          },
        ],
      },
      req,
    );
    const delta = (outs.find((o) => "delta" in o) as { delta: StreamDelta }).delta;
    expect(delta.content).toBe("Spoken text");
    expect(delta.audio).toEqual([
      { ref: `data:audio/mpeg;base64,${mp3B64}`, mime: "audio/mpeg", transcript: "Spoken text", id: "aud_2", expiresAt: 12345 },
    ]);
    expect(delta.videos).toEqual([{ ref: "https://cdn.example/clip.mp4", mime: "video/mp4", durationSec: 5 }]);
  });
});

describe("gemini multimodal enhancements (video + audio)", () => {
  it("encodes video attachments as inlineData and parses audio/video inlineData response parts", () => {
    const req = makeReq({
      dialect: "gemini",
      providerId: "google",
      modelId: "gemini-2.5-flash",
      messages: [
        msg({
          role: "user",
          content: "Analyze this video",
          attachments: [{ id: "v1", kind: "video", name: "clip.mp4", mime: "video/mp4", size: 4, dataUrl: "data:video/mp4;base64,AAAA" }],
        }),
      ],
    });
    const wire = geminiAdapter.buildRequest(req, GEM_CTX);
    const body = JSON.parse(wire.body!);
    expect(body.contents[0].parts).toEqual([
      { inlineData: { mimeType: "video/mp4", data: "AAAA" } },
      { text: "Analyze this video" },
    ]);

    const p = new GeminiParser();
    const pcmB64 = bytesToBase64(new Uint8Array([10, 20, 30, 40]));
    const outs = p.handle({
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { inlineData: { mimeType: "audio/L16;codec=pcm;rate=24000", data: pcmB64 } },
              { inlineData: { mimeType: "audio/mpeg", data: btoa("ID3") } },
              { inlineData: { mimeType: "video/mp4", data: "BBBB" } },
            ],
          },
          finishReason: "STOP",
        },
      ],
    });
    const delta = (outs.find((o) => "delta" in o) as { delta: StreamDelta }).delta;
    expect(delta.audio?.length).toBe(2);
    expect(delta.audio?.[0].mime).toBe("audio/wav");
    expect(base64ToBytes(delta.audio![0].ref.split(",")[1]).length).toBe(44 + 4);
    expect(delta.audio?.[1]).toEqual({ ref: `data:audio/mpeg;base64,${btoa("ID3")}`, mime: "audio/mpeg" });
    expect(delta.videos).toEqual([{ ref: "data:video/mp4;base64,BBBB", mime: "video/mp4" }]);
  });
});
