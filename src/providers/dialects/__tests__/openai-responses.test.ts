import { describe, expect, it } from "vitest";
import type { ChatMessage, ModelInfo, ProviderKind, ReasoningDetail } from "../../../core/types";
import { makeContext } from "../../context";
import { DEF_BY_KIND } from "../../defs";
import { ProviderError, type ChatRequest } from "../../types";
import { frameSse, runFixture } from "../../__tests__/helpers";
import { ResponsesParser, grokEfforts, responsesAdapter, toResponsesInput } from "../openai-responses";
import errorFixture from "../../__fixtures__/openai-responses/error.sse?raw";
import failedFixture from "../../__fixtures__/openai-responses/failed.sse?raw";
import incompleteFixture from "../../__fixtures__/openai-responses/incomplete.sse?raw";
import reasoningToolsFixture from "../../__fixtures__/openai-responses/reasoning-tools.sse?raw";
import textAnnotationsFixture from "../../__fixtures__/openai-responses/text-annotations.sse?raw";

let seq = 0;
function msg(p: Partial<ChatMessage> & Pick<ChatMessage, "role">): ChatMessage {
  seq++;
  return { id: `m${seq}`, convId: "conv-resp", parentId: null, seq, content: "", createdAt: 0, ...p };
}

function request(p: Partial<ChatRequest> = {}): ChatRequest {
  const providerId = p.providerId ?? "openai";
  const modelId = p.modelId ?? "gpt-5.2";
  return {
    ref: `${providerId}:${modelId}`,
    providerId,
    modelId,
    model: undefined,
    dialect: "openai-responses",
    system: "",
    messages: [],
    tools: [],
    params: {},
    passthrough: {},
    extraBody: {},
    stream: true,
    dropped: [],
    convId: "conv-resp",
    ...p,
  };
}

function ctxFor(kind: ProviderKind = "openai", id: string = kind) {
  return makeContext({ id, kind, label: id, enabled: true }, DEF_BY_KIND[kind]);
}

describe("openai-responses stream normalisation (golden fixtures)", () => {
  it("reasoning summary + encrypted_content + text + function_call + usage, then carries encrypted_content to next request", () => {
    const acc = runFixture(new ResponsesParser("openai"), reasoningToolsFixture);
    expect(acc.reasoning).toBe("Planning the lookup.");
    expect(acc.content).toBe("Sure, checking weather.");
    expect(acc.reasoningDetails).toEqual([
      {
        type: "reasoning.encrypted",
        data: "enc_blob_xyz",
        format: "openai-responses-v1",
        id: "rs_1",
      },
    ]);
    expect(acc.toolCalls).toEqual([
      { id: "call_w1", type: "function", function: { name: "get_weather", arguments: '{"city":"NYC"}' } },
    ]);
    expect(acc.meta).toEqual({
      generationId: "resp_001",
      model: "gpt-5.2",
      promptTokens: 80,
      completionTokens: 30,
      cachedTokens: 16,
      reasoningTokens: 12,
      finishReason: "tool_calls",
      nativeFinishReason: "completed",
    });

    // Carry encrypted reasoning + function_call + function_call_output into the next request
    const nextReq = request({
      providerId: "openai",
      modelId: "gpt-5.2",
      system: "Be concise.",
      messages: [
        msg({ role: "user", content: "Weather in NYC?" }),
        msg({
          role: "assistant",
          content: acc.content,
          reasoning: acc.reasoning,
          reasoningDetails: acc.reasoningDetails as ReasoningDetail[],
          toolCalls: acc.toolCalls,
          stats: { providerId: "openai", dialect: "openai-responses" },
        }),
        msg({ role: "tool", toolCallId: "call_w1", toolName: "get_weather", content: '{"tempF":72}' }),
      ],
    });
    const wire = responsesAdapter.buildRequest(nextReq, ctxFor("openai"));
    expect(wire.url).toBe("https://api.openai.com/v1/responses");
    expect(wire.framing).toBe("sse");
    expect(wire.auth).toEqual({ providerId: "openai", style: { type: "bearer" } });
    const body = JSON.parse(wire.body!);
    expect(body.store).toBe(false);
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect(body.instructions).toBe("Be concise.");
    expect(body.input).toEqual([
      { role: "user", content: [{ type: "input_text", text: "Weather in NYC?" }] },
      { type: "reasoning", summary: [], encrypted_content: "enc_blob_xyz", id: "rs_1" },
      { role: "assistant", content: "Sure, checking weather." },
      { type: "function_call", call_id: "call_w1", name: "get_weather", arguments: '{"city":"NYC"}' },
      { type: "function_call_output", call_id: "call_w1", output: '{"tempF":72}' },
    ]);
  });

  it("text + multiple reasoning summaries + web search status + url_citation annotations", () => {
    const acc = runFixture(new ResponsesParser("openai"), textAnnotationsFixture);
    expect(acc.statuses).toEqual(["Searching the web…", "Searching the web…"]);
    expect(acc.reasoning).toBe("First step.\n\nSecond step.");
    expect(acc.content).toBe("RouterChat works offline.");
    expect(acc.annotations).toEqual([
      {
        type: "url_citation",
        url_citation: {
          url: "https://example.com/rc",
          title: "RouterChat Guide",
          start_index: 0,
          end_index: 10,
        },
      },
    ]);
    expect(acc.meta).toEqual({
      generationId: "resp_txt_1",
      model: "gpt-5.2",
      promptTokens: 45,
      completionTokens: 19,
      cachedTokens: 10,
      reasoningTokens: 7,
      finishReason: "stop",
      nativeFinishReason: "completed",
    });
  });

  it("response.incomplete maps max_output_tokens to length and content_filter to content_filter", () => {
    const acc = runFixture(new ResponsesParser("openai"), incompleteFixture);
    expect(acc.content).toBe("Cut off mid-sent");
    expect(acc.meta.finishReason).toBe("length");
    expect(acc.meta.nativeFinishReason).toBe("max_output_tokens");
    expect(acc.meta.promptTokens).toBe(30);
    expect(acc.meta.completionTokens).toBe(16);

    const p = new ResponsesParser("openai");
    const outs = p.push({
      event: "response.incomplete",
      data: JSON.stringify({
        type: "response.incomplete",
        response: { id: "r_cf", status: "incomplete", incomplete_details: { reason: "content_filter" } },
      }),
    });
    expect(outs).toContainEqual({ meta: { generationId: "r_cf", finishReason: "content_filter", nativeFinishReason: "content_filter" } });
  });

  it("response.failed throws ProviderError after partial content", () => {
    const parser = new ResponsesParser("openai");
    let partial = "";
    let caught: unknown;
    for (const f of frameSse(failedFixture)) {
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
    expect(partial).toBe("Starting...");
    expect(caught).toBeInstanceOf(ProviderError);
    const pe = caught as ProviderError;
    expect(pe.code).toBe("server");
    expect(pe.retryable).toBe(true);
    expect(pe.message).toContain("Upstream model runner failed");
  });

  it("mid-stream error event maps insufficient_quota to insufficient_credits", () => {
    const parser = new ResponsesParser("openai");
    let caught: unknown;
    try {
      runFixture(parser, errorFixture);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(ProviderError);
    const pe = caught as ProviderError;
    expect(pe.code).toBe("insufficient_credits");
    expect(pe.retryable).toBe(false);
  });

  it("xAI parser tags encrypted reasoning with xai-responses-v1 format", () => {
    const acc = runFixture(new ResponsesParser("xai"), reasoningToolsFixture);
    expect(acc.reasoningDetails).toEqual([
      {
        type: "reasoning.encrypted",
        data: "enc_blob_xyz",
        format: "xai-responses-v1",
        id: "rs_1",
      },
    ]);
  });

  it("non-streaming parseResponse handles reasoning, annotations, function_call, and usage", () => {
    const req = request({ stream: false });
    const outs = responsesAdapter.parseResponse(
      {
        id: "resp_whole",
        model: "gpt-5.2",
        status: "completed",
        output: [
          { type: "reasoning", id: "rs_w", summary: [{ type: "summary_text", text: "Think." }], encrypted_content: "enc_w" },
          {
            type: "message",
            content: [
              {
                type: "output_text",
                text: "Answer",
                annotations: [{ type: "url_citation", url: "https://a.test", title: "A" }],
              },
            ],
          },
          { type: "function_call", call_id: "call_w", name: "lookup", arguments: '{"q":"a"}' },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      req,
    );
    expect(outs).toContainEqual({ delta: { reasoning: "Think." } });
    expect(outs).toContainEqual({
      delta: { reasoningDetails: [{ type: "reasoning.encrypted", data: "enc_w", format: "openai-responses-v1", id: "rs_w" }] },
    });
    expect(outs).toContainEqual({
      delta: { content: "Answer", annotations: [{ type: "url_citation", url_citation: { url: "https://a.test", title: "A" } }] },
    });
    expect(outs).toContainEqual({
      delta: { toolCalls: [{ id: "call_w", type: "function", function: { name: "lookup", arguments: '{"q":"a"}' } }] },
    });
    expect(outs).toContainEqual({
      meta: { generationId: "resp_whole", model: "gpt-5.2", promptTokens: 10, completionTokens: 5, finishReason: "tool_calls", nativeFinishReason: "completed" },
    });
  });

  it("throws retryable network error when stream drops before completion", () => {
    const parser = new ResponsesParser("openai");
    parser.push({ event: "response.output_text.delta", data: JSON.stringify({ type: "response.output_text.delta", delta: "hi", output_index: 0, content_index: 0 }) });
    expect(() => parser.end()).toThrow(ProviderError);
    try {
      parser.end();
    } catch (e) {
      expect((e as ProviderError).code).toBe("network");
      expect((e as ProviderError).retryable).toBe(true);
    }
  });
});

describe("openai-responses history conversion & provider switch", () => {
  const png = "data:image/png;base64,AAAA";
  const pdf = "data:application/pdf;base64,BBBB";

  it("drops foreign reasoning on provider switch, keeps own encrypted reasoning, and handles tool images + cancelled calls", () => {
    const messages: ChatMessage[] = [
      msg({
        role: "user",
        content: "Inspect",
        attachments: [
          { id: "i1", kind: "image", name: "pic.png", mime: "image/png", size: 4, dataUrl: png },
          { id: "p1", kind: "pdf", name: "doc.pdf", mime: "application/pdf", size: 4, dataUrl: pdf },
        ],
      }),
      // Foreign turn from Anthropic (must drop)
      msg({
        role: "assistant",
        content: "From Claude.",
        reasoningDetails: [
          { type: "reasoning.text", text: "claude thought", signature: "sig_c", format: "anthropic-claude-v1" },
          { type: "reasoning.encrypted", data: "redacted_c", format: "anthropic-claude-v1" },
        ],
        stats: { providerId: "anthropic" },
      }),
      // Foreign turn from xAI (must drop on OpenAI)
      msg({
        role: "assistant",
        content: "From Grok.",
        reasoningDetails: [
          { type: "reasoning.encrypted", data: "enc_xai", format: "xai-responses-v1", id: "rs_xai" },
        ],
        stats: { providerId: "xai" },
      }),
      // Own OpenAI turn (must keep) + two tool calls (one answered with image, one cancelled)
      msg({
        role: "assistant",
        content: "Calling tools.",
        reasoningDetails: [
          { type: "reasoning.encrypted", data: "enc_own", format: "openai-responses-v1", id: "rs_own" },
        ],
        toolCalls: [
          { id: "call_1", type: "function", function: { name: "screenshot", arguments: "{}" } },
          { id: "call_2", type: "function", function: { name: "run", arguments: '{"x":1}' } },
        ],
        stats: { providerId: "openai" },
      }),
      msg({ role: "tool", toolCallId: "call_1", toolName: "screenshot", content: "Captured", toolImages: [png] }),
      msg({ role: "user", content: "Next step" }),
    ];

    const converted = toResponsesInput(request({ providerId: "openai", system: "System", messages }), "openai");
    expect(converted).toMatchInlineSnapshot(`
      {
        "input": [
          {
            "content": [
              {
                "text": "Inspect",
                "type": "input_text",
              },
              {
                "detail": "auto",
                "image_url": "data:image/png;base64,AAAA",
                "type": "input_image",
              },
              {
                "file_data": "data:application/pdf;base64,BBBB",
                "filename": "doc.pdf",
                "type": "input_file",
              },
            ],
            "role": "user",
          },
          {
            "content": "From Claude.",
            "role": "assistant",
          },
          {
            "content": "From Grok.",
            "role": "assistant",
          },
          {
            "encrypted_content": "enc_own",
            "id": "rs_own",
            "summary": [],
            "type": "reasoning",
          },
          {
            "content": "Calling tools.",
            "role": "assistant",
          },
          {
            "arguments": "{}",
            "call_id": "call_1",
            "name": "screenshot",
            "type": "function_call",
          },
          {
            "arguments": "{"x":1}",
            "call_id": "call_2",
            "name": "run",
            "type": "function_call",
          },
          {
            "call_id": "call_1",
            "output": [
              {
                "text": "Captured",
                "type": "input_text",
              },
              {
                "detail": "auto",
                "image_url": "data:image/png;base64,AAAA",
                "type": "input_image",
              },
            ],
            "type": "function_call_output",
          },
          {
            "call_id": "call_2",
            "output": "No result: this tool call was cancelled or not answered.",
            "type": "function_call_output",
          },
          {
            "content": [
              {
                "text": "Next step",
                "type": "input_text",
              },
            ],
            "role": "user",
          },
        ],
        "instructions": "System",
      }
    `);

    // On xAI, tool images go into a follow-up user message and OpenAI encrypted_content is dropped
    const xaiConverted = toResponsesInput(request({ providerId: "xai", messages }), "xai");
    expect(xaiConverted.input.some((i) => i.type === "reasoning" && i.encrypted_content === "enc_own")).toBe(false);
    expect(xaiConverted.input.some((i) => i.type === "reasoning" && i.encrypted_content === "enc_xai")).toBe(true);
    expect(xaiConverted.input).toContainEqual({
      role: "user",
      content: [
        { type: "input_text", text: "[Images returned by tools: screenshot]" },
        { type: "input_image", image_url: png, detail: "auto" },
      ],
    });
  });
});

describe("openai-responses buildRequest, Grok reasoning_effort, and error mapping", () => {
  it("Grok reasoning_effort handling across model families", () => {
    expect(grokEfforts("grok-3-mini")).toEqual(["low", "high"]);
    expect(grokEfforts("grok-4")).toBeNull();
    expect(grokEfforts("grok-4-fast-non-reasoning")).toBeNull();
    expect(grokEfforts("grok-4.5-multi-agent")).toBeNull();
    expect(grokEfforts("grok-4.3")).toEqual(["none", "low", "medium"]);
    expect(grokEfforts("grok-4.5")).toEqual(["low", "medium", "high"]);
    expect(grokEfforts("grok-4.6")).toEqual(["low", "medium", "high", "xhigh"]);
    expect(grokEfforts("grok-5")).toEqual(["low", "medium", "high", "xhigh"]);

    // grok-3-mini: clamps medium -> high, no summary field, includes encrypted_content
    const miniReq = request({
      providerId: "xai",
      modelId: "grok-3-mini",
      messages: [msg({ role: "user", content: "Hi" })],
      params: { reasoning: { effort: "medium" }, frequencyPenalty: 0.5, presencePenalty: 0.2, seed: 42, user: "u1" },
    });
    const miniBody = JSON.parse(responsesAdapter.buildRequest(miniReq, ctxFor("xai")).body!);
    expect(miniBody.store).toBe(false);
    expect(miniBody.reasoning).toEqual({ effort: "high" });
    expect(miniBody.include).toEqual(["reasoning.encrypted_content"]);
    expect(miniBody.seed).toBe(42);
    expect(miniBody.user).toBe("u1");
    expect(miniBody.safety_identifier).toBeUndefined();
    expect(miniReq.dropped.map((d) => d.key)).toEqual(["frequency_penalty", "presence_penalty"]);

    // grok-4: drops reasoning.effort, omits body.reasoning, still requests encrypted_content
    const g4Req = request({
      providerId: "xai",
      modelId: "grok-4",
      messages: [msg({ role: "user", content: "Hi" })],
      params: { reasoning: { effort: "high" } },
    });
    const g4Body = JSON.parse(responsesAdapter.buildRequest(g4Req, ctxFor("xai")).body!);
    expect(g4Body.reasoning).toBeUndefined();
    expect(g4Body.include).toEqual(["reasoning.encrypted_content"]);
    expect(g4Req.dropped).toContainEqual({ key: "reasoning.effort", reason: "This Grok model doesn't take a reasoning effort" });

    // grok-4.3: supports disabling with effort: "none"
    const g43Req = request({
      providerId: "xai",
      modelId: "grok-4.3",
      messages: [msg({ role: "user", content: "Hi" })],
      params: { reasoning: { enabled: false } },
    });
    const g43Body = JSON.parse(responsesAdapter.buildRequest(g43Req, ctxFor("xai")).body!);
    expect(g43Body.reasoning).toEqual({ effort: "none" });
  });

  it("OpenAI buildRequest sets store:false, reasoning summary, verbosity, structured format, tools, web_search, prompt_cache_key, and drops stop", () => {
    const model = {
      id: "gpt-5.2",
      name: "gpt-5.2",
      ref: "openai:gpt-5.2",
      providerId: "openai",
      caps: {
        input: ["text", "image", "pdf"],
        output: ["text"],
        tools: true,
        toolChoice: true,
        parallelTools: true,
        reasoning: { control: "effort", efforts: ["none", "low", "medium", "high"], canDisable: true, visible: "summary", roundTrip: "encrypted" },
        structured: "json_schema",
        webSearch: "native",
        promptCaching: "auto",
        params: null,
        source: "override",
      },
    } as ModelInfo;

    const req = request({
      providerId: "openai",
      modelId: "gpt-5.2",
      model,
      messages: [msg({ role: "user", content: "Hi" })],
      tools: [{ name: "get_weather", description: "Weather", parameters: { type: "object", properties: { city: { type: "string" } } }, strict: true }],
      params: {
        maxTokens: 200,
        stop: ["END"],
        verbosity: "low",
        reasoning: { effort: "xhigh" },
        responseFormat: { type: "json_schema", name: "out", schema: { type: "object", properties: { ok: { type: "boolean" } } }, strict: true },
        webSearch: { enabled: true, contextSize: "medium" },
        toolChoice: "auto",
        parallelToolCalls: false,
        user: "u-123",
      },
    });
    const body = JSON.parse(responsesAdapter.buildRequest(req, ctxFor("openai")).body!);
    expect(body.store).toBe(false);
    expect(body.max_output_tokens).toBe(200);
    expect(body.reasoning).toEqual({ effort: "high", summary: "auto" });
    expect(body.include).toEqual(["reasoning.encrypted_content"]);
    expect(body.text).toMatchObject({
      verbosity: "low",
      format: { type: "json_schema", name: "out", strict: true },
    });
    expect(body.tools).toHaveLength(2);
    expect(body.tools[0]).toMatchObject({ type: "function", name: "get_weather", strict: true });
    expect(body.tools[1]).toEqual({ type: "web_search", search_context_size: "medium" });
    expect(body.tool_choice).toBe("auto");
    expect(body.parallel_tool_calls).toBe(false);
    expect(body.safety_identifier).toBe("u-123");
    expect(body.prompt_cache_key).toBe("conv-resp");
    expect(req.dropped).toContainEqual({ key: "stop", reason: "The Responses API has no stop sequences" });
  });

  it("maps HTTP 402 and billing errors to insufficient_credits", () => {
    const e402 = responsesAdapter.parseError(402, JSON.stringify({ error: { message: "Payment required" } }), {});
    expect(e402.code).toBe("insufficient_credits");
    expect(e402.retryable).toBe(false);

    const eQuota = responsesAdapter.parseError(
      429,
      JSON.stringify({ error: { code: "insufficient_quota", message: "You exceeded your current quota" } }),
      {},
    );
    expect(eQuota.code).toBe("insufficient_credits");
    expect(eQuota.retryable).toBe(false);
  });
});
