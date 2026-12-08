import { describe, expect, it } from "vitest";
import type { ChatMessage, ReasoningDetail } from "../../../core/types";
import { makeContext } from "../../context";
import { DEF_BY_KIND } from "../../defs";
import { ProviderError, type ChatRequest } from "../../types";
import { frameSse, runFixture } from "../../__tests__/helpers";
import {
  GEMINI_FORMAT,
  GeminiParser,
  SKIP_SIGNATURE,
  TEXT_SIGNATURE_ID,
  geminiAdapter,
  geminiProfile,
  toGeminiContents,
} from "../gemini";
import errorFixture from "../../__fixtures__/gemini/error.sse?raw";
import inlineImageFixture from "../../__fixtures__/gemini/inline-image.sse?raw";
import textGroundingFixture from "../../__fixtures__/gemini/text-grounding.sse?raw";
import thoughtToolsFixture from "../../__fixtures__/gemini/thought-tools.sse?raw";

let seq = 0;
function msg(p: Partial<ChatMessage> & Pick<ChatMessage, "role">): ChatMessage {
  seq++;
  return { id: `m${seq}`, convId: "conv-gem", parentId: null, seq, content: "", createdAt: 0, ...p };
}

function request(p: Partial<ChatRequest> = {}): ChatRequest {
  const providerId = p.providerId ?? "google";
  const modelId = p.modelId ?? "gemini-2.5-pro";
  return {
    ref: `${providerId}:${modelId}`,
    providerId,
    modelId,
    model: undefined,
    dialect: "gemini",
    system: "",
    messages: [],
    tools: [],
    params: {},
    passthrough: {},
    extraBody: {},
    stream: true,
    dropped: [],
    convId: "conv-gem",
    ...p,
  };
}

function ctxFor() {
  return makeContext({ id: "google", kind: "google", label: "Google Gemini", enabled: true }, DEF_BY_KIND.google);
}

describe("gemini stream normalisation (golden fixtures)", () => {
  it("text + grounding annotations deduplicated by URL + usage", () => {
    const acc = runFixture(new GeminiParser(), textGroundingFixture);
    expect(acc.content).toBe("Paris is the capital of France.");
    expect(acc.reasoning).toBe("");
    expect(acc.annotations).toEqual([
      { type: "url_citation", url_citation: { url: "https://en.wikipedia.org/wiki/Paris", title: "Paris - Wikipedia" } },
      { type: "url_citation", url_citation: { url: "https://paris.example/info", title: "Paris Info" } },
    ]);
    expect(acc.meta).toEqual({
      generationId: "gem_txt_1",
      model: "gemini-2.5-flash",
      promptTokens: 20,
      completionTokens: 12,
      cachedTokens: 8,
      finishReason: "stop",
      nativeFinishReason: "STOP",
    });
  });

  it("thought parts + thoughtSignature preserved on functionCall and text + grounding + functionResponse round-trip", () => {
    const acc = runFixture(new GeminiParser(), thoughtToolsFixture);
    expect(acc.reasoning).toBe("Thinking about Paris.");
    expect(acc.content).toBe("Looking up Paris.");
    expect(acc.reasoningDetails).toEqual([
      {
        type: "reasoning.encrypted",
        data: "sig_gem_text",
        format: GEMINI_FORMAT,
        id: TEXT_SIGNATURE_ID,
      },
    ]);
    expect(acc.toolCalls).toEqual([
      {
        id: "fc_gem_1",
        type: "function",
        function: { name: "get_weather", arguments: '{"city":"Paris"}' },
        extra: { thoughtSignature: "sig_gem_call", geminiId: "fc_gem_1" },
      },
    ]);
    expect(acc.annotations).toEqual([
      { type: "url_citation", url_citation: { url: "https://weather.example/paris", title: "Paris Weather" } },
    ]);
    expect(acc.meta).toEqual({
      generationId: "gem_1",
      model: "gemini-2.5-pro",
      promptTokens: 40,
      completionTokens: 28,
      reasoningTokens: 10,
      cachedTokens: 5,
      finishReason: "tool_calls",
      nativeFinishReason: "STOP",
    });

    // Round-trip assistant turn + functionResponse + tool image into next Gemini request
    const img = "data:image/png;base64,iVBORw0KGgo=";
    const nextReq = request({
      modelId: "gemini-2.5-pro",
      system: "Weather helper",
      messages: [
        msg({ role: "user", content: "Weather in Paris?" }),
        msg({
          role: "assistant",
          content: acc.content,
          reasoning: acc.reasoning,
          reasoningDetails: acc.reasoningDetails as ReasoningDetail[],
          toolCalls: acc.toolCalls,
          stats: { providerId: "google", dialect: "gemini" },
        }),
        msg({
          role: "tool",
          toolCallId: "fc_gem_1",
          toolName: "get_weather",
          content: "18C and sunny",
          toolImages: [img],
        }),
      ],
    });
    const wire = geminiAdapter.buildRequest(nextReq, ctxFor());
    expect(wire.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse");
    expect(wire.auth).toEqual({ providerId: "google", style: { type: "header", name: "x-goog-api-key" } });
    const body = JSON.parse(wire.body!);
    expect(body.systemInstruction).toEqual({ parts: [{ text: "Weather helper" }] });
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "Weather in Paris?" }] },
      {
        role: "model",
        parts: [
          { text: "Looking up Paris.", thoughtSignature: "sig_gem_text" },
          {
            functionCall: { id: "fc_gem_1", name: "get_weather", args: { city: "Paris" } },
            thoughtSignature: "sig_gem_call",
          },
        ],
      },
      {
        role: "user",
        parts: [
          { functionResponse: { id: "fc_gem_1", name: "get_weather", response: { content: "18C and sunny" } } },
          { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
        ],
      },
    ]);
  });

  it("inline images emitted while thought inline images are ignored", () => {
    const acc = runFixture(new GeminiParser(), inlineImageFixture);
    expect(acc.reasoning).toBe("Drafting image.");
    expect(acc.content).toBe("Here is your icon:");
    expect(acc.images).toEqual(["data:image/png;base64,iVBORw0KGgo="]);
    expect(acc.meta.completionTokens).toBe(29);
    expect(acc.meta.reasoningTokens).toBe(4);
  });

  it("mid-stream error throws retryable overloaded ProviderError after partial text", () => {
    const parser = new GeminiParser();
    let partial = "";
    let caught: unknown;
    for (const f of frameSse(errorFixture)) {
      if (f.kind !== "event") continue;
      try {
        for (const out of parser.push(f.ev)) {
          if ("delta" in out && out.delta.content) partial += out.delta.content;
        }
      } catch (e) {
        caught = e;
        break;
      }
    }
    expect(partial).toBe("Partial answer");
    expect(caught).toBeInstanceOf(ProviderError);
    const pe = caught as ProviderError;
    expect(pe.status).toBe(503);
    expect(pe.code).toBe("overloaded");
    expect(pe.retryable).toBe(true);
  });

  it("non-streaming parseResponse handles promptFeedback block and regular responses", () => {
    const blocked = geminiAdapter.parseResponse(
      { promptFeedback: { blockReason: "SAFETY" } },
      request({ stream: false }),
    );
    expect(blocked).toContainEqual({ delta: { content: "_Gemini blocked this prompt (safety)._" } });
    expect(blocked).toContainEqual({ meta: { finishReason: "content_filter", nativeFinishReason: "SAFETY" } });

    const ok = geminiAdapter.parseResponse(
      {
        responseId: "gem_ns",
        modelVersion: "gemini-2.5-flash",
        candidates: [{ content: { role: "model", parts: [{ text: "Hi", thoughtSignature: "sig_ns" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 },
      },
      request({ stream: false }),
    );
    expect(ok).toContainEqual({ delta: { content: "Hi" } });
    expect(ok).toContainEqual({
      delta: { reasoningDetails: [{ type: "reasoning.encrypted", data: "sig_ns", format: GEMINI_FORMAT, id: TEXT_SIGNATURE_ID }] },
    });
  });

  it("throws server error on empty stream and network error on premature EOF", () => {
    expect(() => new GeminiParser().end()).toThrow(ProviderError);
    const p = new GeminiParser();
    p.push({ data: JSON.stringify({ candidates: [{ content: { parts: [{ text: "partial" }] } }] }) });
    try {
      p.end();
      expect.unreachable();
    } catch (e) {
      expect((e as ProviderError).code).toBe("network");
      expect((e as ProviderError).retryable).toBe(true);
    }
  });
});

describe("gemini history conversion & provider switch", () => {
  const png = "data:image/png;base64,AAAA";

  it("drops foreign thought signatures on provider switch, injects skip sentinel on Gemini 3 functionCall, and handles cancelled tool calls", () => {
    const messages: ChatMessage[] = [
      msg({
        role: "user",
        content: "Look at this",
        attachments: [{ id: "img1", kind: "image", name: "a.png", mime: "image/png", size: 4, dataUrl: png }],
      }),
      // Foreign assistant turn from Anthropic / OpenRouter: signatures and native ids must be dropped
      msg({
        role: "assistant",
        content: "Running lookup",
        reasoningDetails: [
          { type: "reasoning.text", text: "foreign", signature: "sig_anth", format: "anthropic-claude-v1" },
          { type: "reasoning.encrypted", data: "sig_stolen_gem", format: GEMINI_FORMAT, id: TEXT_SIGNATURE_ID },
        ],
        toolCalls: [
          {
            id: "toolu_1",
            type: "function",
            function: { name: "search", arguments: '{"q":"cats"}' },
            extra: { thoughtSignature: "foreign_call_sig", geminiId: "foreign_gem_id" },
          },
          { id: "toolu_2", type: "function", function: { name: "ping", arguments: "{}" } },
        ],
        stats: { providerId: "anthropic" },
      }),
      msg({ role: "tool", toolCallId: "toolu_1", toolName: "search", content: "found 3" }),
      // Own Google turn: preserves text thoughtSignature and OpenAI-compat extra_content.google.thought_signature
      msg({
        role: "assistant",
        content: "Checking details",
        reasoningDetails: [
          { type: "reasoning.encrypted", data: "own_text_sig", format: GEMINI_FORMAT, id: TEXT_SIGNATURE_ID },
        ],
        toolCalls: [
          {
            id: "call_compat",
            type: "function",
            function: { name: "detail", arguments: '{"id":1}' },
            extra: { extra_content: { google: { thought_signature: "compat_call_sig" } } },
          },
        ],
        stats: { providerId: "google" },
      }),
      msg({ role: "tool", toolCallId: "call_compat", toolName: "detail", content: "boom", toolStatus: "error" }),
      msg({ role: "user", content: "Thanks" }),
    ];

    // Gemini 3: injects SKIP_SIGNATURE on first foreign functionCall, drops foreign signatures, preserves own signatures
    const gen3 = toGeminiContents(request({ providerId: "google", modelId: "gemini-3-flash", messages }), true);
    expect(gen3).toMatchInlineSnapshot(`
      {
        "contents": [
          {
            "parts": [
              {
                "inlineData": {
                  "data": "AAAA",
                  "mimeType": "image/png",
                },
              },
              {
                "text": "Look at this",
              },
            ],
            "role": "user",
          },
          {
            "parts": [
              {
                "text": "Running lookup",
              },
              {
                "functionCall": {
                  "args": {
                    "q": "cats",
                  },
                  "name": "search",
                },
                "thoughtSignature": "skip_thought_signature_validator",
              },
              {
                "functionCall": {
                  "args": {},
                  "name": "ping",
                },
              },
            ],
            "role": "model",
          },
          {
            "parts": [
              {
                "functionResponse": {
                  "name": "search",
                  "response": {
                    "content": "found 3",
                  },
                },
              },
              {
                "functionResponse": {
                  "name": "ping",
                  "response": {
                    "error": "No result: this tool call was cancelled or not answered.",
                  },
                },
              },
            ],
            "role": "user",
          },
          {
            "parts": [
              {
                "text": "Checking details",
                "thoughtSignature": "own_text_sig",
              },
              {
                "functionCall": {
                  "args": {
                    "id": 1,
                  },
                  "name": "detail",
                },
                "thoughtSignature": "compat_call_sig",
              },
            ],
            "role": "model",
          },
          {
            "parts": [
              {
                "functionResponse": {
                  "name": "detail",
                  "response": {
                    "error": "boom",
                  },
                },
              },
              {
                "text": "Thanks",
              },
            ],
            "role": "user",
          },
        ],
        "system": "",
      }
    `);

    // Gemini 2.5: no SKIP_SIGNATURE sentinel on foreign functionCall, foreign signatures still dropped
    const gen25 = toGeminiContents(request({ providerId: "google", modelId: "gemini-2.5-pro", messages }), false);
    expect(gen25.contents[1].parts[1]).toEqual({ functionCall: { name: "search", args: { q: "cats" } } });
    expect(gen25.contents[1].parts[0]).toEqual({ text: "Running lookup" });
    expect(gen25.contents[3].parts[0]).toEqual({ text: "Checking details", thoughtSignature: "own_text_sig" });
    expect(gen25.contents[3].parts[1]).toMatchObject({ thoughtSignature: "compat_call_sig" });
  });
});

describe("gemini buildRequest, thinkingConfig, tools, and error mapping", () => {
  it("Gemini 3 uses thinkingLevel and allows googleSearch alongside functionDeclarations", () => {
    expect(geminiProfile("gemini-3-flash")).toMatchObject({ gen3: true, levels: ["minimal", "low", "medium", "high"] });
    expect(geminiProfile("gemini-3-pro")).toMatchObject({ gen3: true, levels: ["low", "high"] });

    const req = request({
      modelId: "models/gemini-3-pro",
      messages: [msg({ role: "user", content: "Search and call" })],
      tools: [
        { name: "no_args", description: "Empty object", parameters: { type: "object", properties: {} } },
        { name: "with_args", description: "With arg", parameters: { type: "object", properties: { q: { type: "string" } } } },
      ],
      params: {
        reasoning: { effort: "medium" },
        webSearch: { enabled: true },
        toolChoice: { name: "with_args" },
        responseFormat: { type: "json_schema", name: "res", schema: { type: "object", properties: { ok: { type: "boolean" } } } },
        user: "u1",
      },
      passthrough: { extra_body: { google: { cached_content: "cachedContents/123" } } },
    });
    const wire = geminiAdapter.buildRequest(req, ctxFor());
    expect(wire.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-3-pro:streamGenerateContent?alt=sse");
    const body = JSON.parse(wire.body!);
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "high", includeThoughts: true });
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseJsonSchema).toEqual({ type: "object", properties: { ok: { type: "boolean" } } });
    // Empty object schema parameters stripped for Gemini
    expect(body.tools[0].functionDeclarations[0]).toEqual({ name: "no_args", description: "Empty object" });
    expect(body.tools[1]).toEqual({ googleSearch: {} });
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["with_args"] } });
    expect(body.cachedContent).toBe("cachedContents/123");
    expect(req.dropped).toContainEqual({ key: "user", reason: "Gemini has no user field" });
  });

  it("Gemini 2.5 uses thinkingBudget, allows disabling on 2.5-flash, clamps 2.5-pro, and drops googleSearch with function calls", () => {
    const flashReq = request({
      modelId: "gemini-2.5-flash",
      messages: [msg({ role: "user", content: "Fast" })],
      tools: [{ name: "fn", parameters: { type: "object", properties: { a: { type: "string" } } } }],
      params: { reasoning: { enabled: false }, webSearch: { enabled: true } },
    });
    const flashBody = JSON.parse(geminiAdapter.buildRequest(flashReq, ctxFor()).body!);
    expect(flashBody.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
    expect(flashBody.tools).toHaveLength(1);
    expect(flashReq.dropped.some((d) => d.key === "web")).toBe(true);

    const proReq = request({
      modelId: "gemini-2.5-pro",
      messages: [msg({ role: "user", content: "No think" })],
      params: { reasoning: { enabled: false } },
      stream: false,
    });
    const proWire = geminiAdapter.buildRequest(proReq, ctxFor());
    expect(proWire.url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:generateContent");
    const proBody = JSON.parse(proWire.body!);
    expect(proBody.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 128, includeThoughts: true });
    expect(proReq.dropped.some((d) => d.key === "reasoning.enabled")).toBe(true);
  });

  it("maps HTTP 402 and billing/quota errors to insufficient_credits", () => {
    const e402 = geminiAdapter.parseError(402, JSON.stringify({ error: { code: 402, message: "Billing required" } }), {});
    expect(e402.code).toBe("insufficient_credits");
    expect(e402.retryable).toBe(false);

    const eQuota = geminiAdapter.parseError(
      400,
      JSON.stringify({ error: { code: 400, status: "INVALID_ARGUMENT", message: "Quota exceeded for billing account" } }),
      {},
    );
    expect(eQuota.code).toBe("insufficient_credits");
    expect(eQuota.retryable).toBe(false);
  });
});
