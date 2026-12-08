import { afterEach, describe, expect, it } from "vitest";
import type { ChatMessage, ProviderKind, ReasoningDetail } from "../../../core/types";
import { makeContext } from "../../context";
import { DEF_BY_KIND } from "../../defs";
import { ProviderError, type ChatRequest } from "../../types";
import { frameSse, runFixture } from "../../__tests__/helpers";
import {
  ANTHROPIC_FORMAT,
  AnthropicParser,
  BINDING_BETA,
  LAYOUT_ID,
  MAX_CONTINUATIONS,
  anthropicAdapter,
  anthropicOverrides,
  claudeProfile,
  resetAnthropicOverrides,
  toAnthropicMessages,
} from "../anthropic";
import errorFixture from "../../__fixtures__/anthropic/error.sse?raw";
import redactedThinkingFixture from "../../__fixtures__/anthropic/redacted-thinking.sse?raw";
import serverSearchPauseFixture from "../../__fixtures__/anthropic/server-search-pause.sse?raw";
import textFixture from "../../__fixtures__/anthropic/text.sse?raw";
import thinkingToolsFixture from "../../__fixtures__/anthropic/thinking-tools.sse?raw";

let seq = 0;
function msg(p: Partial<ChatMessage> & Pick<ChatMessage, "role">): ChatMessage {
  seq++;
  return { id: `m${seq}`, convId: "conv-1", parentId: null, seq, content: "", createdAt: 0, ...p };
}

function request(p: Partial<ChatRequest> = {}): ChatRequest {
  const providerId = p.providerId ?? "anthropic";
  const modelId = p.modelId ?? "claude-sonnet-4-5-20250929";
  return {
    ref: `${providerId}:${modelId}`,
    providerId,
    modelId,
    model: undefined,
    dialect: "anthropic",
    system: "",
    messages: [],
    tools: [],
    params: {},
    passthrough: {},
    extraBody: {},
    stream: true,
    dropped: [],
    convId: "conv-1",
    ...p,
  };
}

function ctxFor(kind: ProviderKind = "anthropic", id: string = kind) {
  return makeContext({ id, kind, label: id, enabled: true }, DEF_BY_KIND[kind]);
}

afterEach(() => {
  resetAnthropicOverrides();
});

describe("anthropic stream normalisation (golden fixtures)", () => {
  it("text: accumulates text, usage (including cache read/write), and end_turn stop reason", () => {
    const acc = runFixture(new AnthropicParser(request({ modelId: "claude-opus-4-7" })), textFixture);
    expect(acc.content).toBe("Hello from Claude!");
    expect(acc.reasoning).toBe("");
    expect(acc.reasoningDetails).toEqual([]);
    expect(acc.toolCalls).toEqual([]);
    expect(acc.meta).toEqual({
      model: "claude-opus-4-7",
      generationId: "msg_01txt",
      promptTokens: 50,
      cachedTokens: 15,
      cacheWriteTokens: 10,
      completionTokens: 14,
      finishReason: "stop",
      nativeFinishReason: "end_turn",
    });
  });

  it("thinking + signature + text + multiple tool_use calls", () => {
    const acc = runFixture(new AnthropicParser(request()), thinkingToolsFixture);
    expect(acc.reasoning).toBe("Let me inspect both files.");
    expect(acc.content).toBe("Checking now.");
    expect(acc.reasoningDetails).toEqual([
      {
        type: "reasoning.text",
        text: "Let me inspect both files.",
        signature: "sig_anth_001",
        format: ANTHROPIC_FORMAT,
        index: 0,
      },
    ]);
    expect(acc.toolCalls).toEqual([
      { id: "toolu_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
      { id: "toolu_2", type: "function", function: { name: "read_file", arguments: '{"path":"b.ts"}' } },
    ]);
    expect(acc.meta).toEqual({
      model: "claude-sonnet-4-5-20250929",
      generationId: "msg_01abc",
      promptTokens: 170,
      cachedTokens: 50,
      cacheWriteTokens: 20,
      completionTokens: 42,
      finishReason: "tool_calls",
      nativeFinishReason: "tool_use",
    });
  });

  it("redacted_thinking + thinking round-trips unmodified in original order", () => {
    const acc = runFixture(new AnthropicParser(request({ modelId: "claude-sonnet-4-6" })), redactedThinkingFixture);
    expect(acc.content).toBe("Here is the answer.");
    expect(acc.reasoning).toBe("Safe summary thought.");
    expect(acc.reasoningDetails).toEqual([
      { type: "reasoning.encrypted", data: "EmwKAhgB_redacted_payload", format: ANTHROPIC_FORMAT, index: 0 },
      { type: "reasoning.text", text: "Safe summary thought.", signature: "sig_after_redacted", format: ANTHROPIC_FORMAT, index: 1 },
    ]);

    const nextReq = request({
      modelId: "claude-sonnet-4-6",
      messages: [
        msg({ role: "user", content: "Question" }),
        msg({
          role: "assistant",
          content: acc.content,
          reasoning: acc.reasoning,
          reasoningDetails: acc.reasoningDetails as ReasoningDetail[],
          stats: { providerId: "anthropic", dialect: "anthropic" },
        }),
        msg({ role: "user", content: "Follow up" }),
      ],
    });
    const conv = toAnthropicMessages(nextReq, { kind: "anthropic", claude: true, keepThinking: true, keepServer: false });
    expect(conv.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "redacted_thinking", data: "EmwKAhgB_redacted_payload" },
        { type: "thinking", thinking: "Safe summary thought.", signature: "sig_after_redacted" },
        { type: "text", text: "Here is the answer." },
      ],
    });
  });

  it("server web search + citations + pause_turn continuation preserves server blocks and usageBase", () => {
    const req = request({
      modelId: "claude-opus-4-7",
      messages: [msg({ role: "user", content: "What does RouterChat support?" })],
      params: { webSearch: { enabled: true } },
    });
    const parser = new AnthropicParser(req);
    const acc = runFixture(parser, serverSearchPauseFixture);
    expect(acc.statuses).toEqual(["Searching the web…"]);
    expect(acc.content).toBe("According to the docs");
    expect(acc.annotations).toEqual([
      { type: "url_citation", url_citation: { url: "https://docs.example/rc", title: "RouterChat Docs" } },
      {
        type: "url_citation",
        url_citation: {
          url: "https://docs.example/rc",
          title: "RouterChat Docs",
          content: "RouterChat supports native dialects.",
        },
      },
    ]);
    expect(acc.meta.finishReason).toBe("pause_turn");
    expect(acc.meta.nativeFinishReason).toBe("pause_turn");

    const cont = parser.continuation();
    expect(cont).not.toBeNull();
    expect(cont!.messages).toHaveLength(2);
    const partial = cont!.messages[1];
    expect(partial.role).toBe("assistant");
    expect(partial.content).toBe("According to the docs");
    expect(partial.reasoningDetails?.some((d) => d.type === "reasoning.encrypted" && d.id === LAYOUT_ID)).toBe(true);
    expect((cont!.passthrough.$meta as Record<string, unknown>).continuation).toBe(1);
    expect((cont!.passthrough.$meta as Record<string, unknown>).usageBase).toMatchObject({
      promptTokens: 90,
      cachedTokens: 30,
      completionTokens: 22,
    });

    // Continuation builds back with raw server blocks + citations intact
    const contBody = JSON.parse(anthropicAdapter.buildRequest(cont!, ctxFor()).body!);
    expect(contBody.messages[1].role).toBe("assistant");
    expect(contBody.messages[1].content[0]).toMatchObject({
      type: "server_tool_use",
      id: "srvtoolu_1",
      name: "web_search",
      input: { query: "routerchat" },
    });
    expect(contBody.messages[1].content[1]).toMatchObject({ type: "web_search_tool_result", tool_use_id: "srvtoolu_1" });
    expect(contBody.messages[1].content[2]).toMatchObject({ type: "text", text: "According to the docs" });
    expect(contBody.messages[1].content[2].citations).toHaveLength(1);

    // Respects MAX_CONTINUATIONS limit
    const capped = new AnthropicParser({
      ...req,
      passthrough: { $meta: { continuation: MAX_CONTINUATIONS } },
    });
    runFixture(capped, serverSearchPauseFixture);
    expect(capped.continuation()).toBeNull();
  });

  it("mid-stream overloaded_error throws retryable ProviderError after partial content", () => {
    const parser = new AnthropicParser(request());
    const framed = frameSse(errorFixture);
    let content = "";
    let caught: unknown;
    for (const f of framed) {
      if (f.kind !== "event") continue;
      try {
        for (const out of parser.push(f.ev)) {
          if ("delta" in out && out.delta.content) content += out.delta.content;
        }
      } catch (e) {
        caught = e;
        break;
      }
    }
    expect(content).toBe("Partial text");
    expect(caught).toBeInstanceOf(ProviderError);
    const pe = caught as ProviderError;
    expect(pe.code).toBe("overloaded");
    expect(pe.retryable).toBe(true);
    expect(pe.message).toContain("Overloaded");
  });

  it("non-streaming parseResponse handles thinking, text, tool_use, and error payloads", () => {
    const req = request({ stream: false });
    const outs = anthropicAdapter.parseResponse(
      {
        id: "msg_ns_1",
        model: "claude-sonnet-4-5-20250929",
        content: [
          { type: "thinking", thinking: "Step 1", signature: "sig_ns" },
          { type: "text", text: "Calling tool" },
          { type: "tool_use", id: "toolu_ns", name: "get_time", input: { tz: "UTC" } },
        ],
        stop_reason: "tool_use",
        usage: { input_tokens: 12, output_tokens: 18 },
      },
      req,
    );
    expect(outs).toContainEqual({ delta: { reasoning: "Step 1" } });
    expect(outs).toContainEqual({
      delta: { reasoningDetails: [{ type: "reasoning.text", text: "Step 1", signature: "sig_ns", format: ANTHROPIC_FORMAT, index: 0 }] },
    });
    expect(outs).toContainEqual({ delta: { content: "Calling tool" } });
    expect(outs).toContainEqual({
      delta: { toolCalls: [{ id: "toolu_ns", type: "function", function: { name: "get_time", arguments: '{"tz":"UTC"}' } }] },
    });
    expect(outs).toContainEqual({
      meta: { promptTokens: 12, cachedTokens: 0, cacheWriteTokens: 0, completionTokens: 18, finishReason: "tool_calls", nativeFinishReason: "tool_use" },
    });

    expect(() =>
      anthropicAdapter.parseResponse({ type: "error", error: { type: "overloaded_error", message: "Busy" } }, req),
    ).toThrow(ProviderError);
  });

  it("throws retryable network error when stream drops before message_stop", () => {
    const parser = new AnthropicParser(request());
    parser.push({ event: "message_start", data: JSON.stringify({ type: "message_start", message: { id: "m1", model: "claude-opus-4-7", usage: { input_tokens: 5 } } }) });
    expect(() => parser.end()).toThrow(ProviderError);
    try {
      parser.end();
    } catch (e) {
      expect((e as ProviderError).code).toBe("network");
      expect((e as ProviderError).retryable).toBe(true);
    }
  });
});

describe("anthropic history conversion & provider switch", () => {
  const png = "data:image/png;base64,iVBORw0KGgo=";
  const pdf = "data:application/pdf;base64,JVBERi0xLjQ=";

  it("merges multiple tool_results into one user message with images inside tool_result, converts PDFs to document blocks, and drops foreign signatures on provider switch", () => {
    const messages: ChatMessage[] = [
      msg({
        role: "user",
        content: "Read the spec PDF",
        attachments: [
          { id: "pdf1", kind: "pdf", name: "spec.pdf", mime: "application/pdf", size: 128, dataUrl: pdf },
        ],
      }),
      // Same-provider Anthropic turn: thinking + signature + multiple tool calls
      msg({
        role: "assistant",
        content: "Inspecting both.",
        reasoning: "Need screenshot and file",
        reasoningDetails: [
          { type: "reasoning.text", text: "Need screenshot and file", signature: "sig_anth_keep", format: ANTHROPIC_FORMAT, index: 0 },
        ],
        toolCalls: [
          { id: "toolu_img", type: "function", function: { name: "view_image", arguments: '{"path":"ui.png"}' } },
          { id: "toolu_txt", type: "function", function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
          { id: "toolu_cancel", type: "function", function: { name: "run_cmd", arguments: '{"cmd":"ls"}' } },
        ],
        stats: { providerId: "anthropic" },
      }),
      msg({ role: "tool", toolCallId: "toolu_img", toolName: "view_image", content: "Rendered UI", toolImages: [png] }),
      msg({ role: "tool", toolCallId: "toolu_txt", toolName: "read_file", content: "file missing", toolStatus: "error" }),
      // Provider switch mid-conversation: turn came from OpenRouter / OpenAI with foreign signatures
      msg({
        role: "assistant",
        content: "Switching models now.",
        reasoning: "Foreign reasoning",
        reasoningDetails: [
          { type: "reasoning.text", text: "Foreign Claude-shaped detail", signature: "sig_foreign_or", format: ANTHROPIC_FORMAT, index: 0 },
          { type: "reasoning.encrypted", data: "enc_openai_foreign", format: "openai-responses-v1" },
        ],
        stats: { providerId: "openrouter" },
      }),
      msg({ role: "user", content: "Continue on Anthropic." }),
    ];

    const conv = toAnthropicMessages(request({ providerId: "anthropic", messages }), {
      kind: "anthropic",
      claude: true,
      keepThinking: true,
      keepServer: false,
    });

    expect(conv.hasToolBlocks).toBe(true);
    expect(conv.messages).toMatchInlineSnapshot(`
      [
        {
          "content": [
            {
              "source": {
                "data": "JVBERi0xLjQ=",
                "media_type": "application/pdf",
                "type": "base64",
              },
              "title": "spec.pdf",
              "type": "document",
            },
            {
              "text": "Read the spec PDF",
              "type": "text",
            },
          ],
          "role": "user",
        },
        {
          "content": [
            {
              "signature": "sig_anth_keep",
              "thinking": "Need screenshot and file",
              "type": "thinking",
            },
            {
              "text": "Inspecting both.",
              "type": "text",
            },
            {
              "id": "toolu_img",
              "input": {
                "path": "ui.png",
              },
              "name": "view_image",
              "type": "tool_use",
            },
            {
              "id": "toolu_txt",
              "input": {
                "path": "a.ts",
              },
              "name": "read_file",
              "type": "tool_use",
            },
            {
              "id": "toolu_cancel",
              "input": {
                "cmd": "ls",
              },
              "name": "run_cmd",
              "type": "tool_use",
            },
          ],
          "role": "assistant",
        },
        {
          "content": [
            {
              "content": [
                {
                  "text": "Rendered UI",
                  "type": "text",
                },
                {
                  "source": {
                    "data": "iVBORw0KGgo=",
                    "media_type": "image/png",
                    "type": "base64",
                  },
                  "type": "image",
                },
              ],
              "tool_use_id": "toolu_img",
              "type": "tool_result",
            },
            {
              "content": "Error: file missing",
              "is_error": true,
              "tool_use_id": "toolu_txt",
              "type": "tool_result",
            },
            {
              "content": "No result: this tool call was cancelled or not answered.",
              "is_error": true,
              "tool_use_id": "toolu_cancel",
              "type": "tool_result",
            },
          ],
          "role": "user",
        },
        {
          "content": [
            {
              "text": "Switching models now.",
              "type": "text",
            },
          ],
          "role": "assistant",
        },
        {
          "content": [
            {
              "text": "Continue on Anthropic.",
              "type": "text",
            },
          ],
          "role": "user",
        },
      ]
    `);
  });

  it("falls back to extracted text for PDFs on non-Claude Anthropic-compatible endpoints without PDF caps", () => {
    const messages = [
      msg({
        role: "user",
        content: "Summarize",
        attachments: [
          { id: "p1", kind: "pdf", name: "a.pdf", mime: "application/pdf", size: 10, dataUrl: pdf, text: "Extracted PDF" },
          { id: "p2", kind: "pdf", name: "b.pdf", mime: "application/pdf", size: 10, dataUrl: pdf },
        ],
      }),
    ];
    const conv = toAnthropicMessages(request({ providerId: "ollama", modelId: "qwen3", messages }), {
      kind: "ollama",
      claude: false,
      keepThinking: true,
      keepServer: false,
    });
    expect(conv.messages[0].content).toEqual([
      {
        type: "text",
        text: 'Summarize\n\n<file name="a.pdf">\nExtracted PDF\n</file>\n\n[PDF "b.pdf" not sent: this provider can\'t read PDFs]',
      },
    ]);
  });
});

describe("anthropic buildRequest, thinking profiles, caching, errors, and override cache", () => {
  it("adaptive thinking profile (claude-opus-4-7): adaptive + display + block_binding + output_config.effort + drops sampling", () => {
    const req = request({
      modelId: "claude-opus-4-7",
      messages: [msg({ role: "user", content: "Think hard" })],
      params: {
        reasoning: { enabled: true, effort: "xhigh" },
        temperature: 0.7,
        topP: 0.9,
        topK: 40,
      },
    });
    const wire = anthropicAdapter.buildRequest(req, ctxFor());
    expect(wire.url).toBe("https://api.anthropic.com/v1/messages");
    expect(wire.framing).toBe("sse");
    expect(wire.auth).toEqual({ providerId: "anthropic", style: { type: "header", name: "x-api-key" } });
    expect(wire.headers["anthropic-version"]).toBe("2023-06-01");
    expect(wire.headers["anthropic-beta"]).toContain(BINDING_BETA);
    expect(JSON.stringify(wire.headers)).not.toMatch(/x-api-key/i);

    const body = JSON.parse(wire.body!);
    expect(body.thinking).toEqual({
      type: "adaptive",
      display: "summarized",
      block_binding: { prefix_mismatch_behavior: "drop_block" },
    });
    expect(body.output_config).toEqual({ effort: "xhigh" });
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.top_k).toBeUndefined();
    expect(req.dropped.map((d) => d.key)).toEqual(["temperature", "top_p", "top_k"]);
  });

  it("legacy budget thinking profile (claude-sonnet-4-5-20250929): budget_tokens + auto-adjusts max_tokens + sampling rules", () => {
    expect(claudeProfile("claude-sonnet-4-5-20250929").thinking).toBe("budget");
    expect(claudeProfile("claude-opus-4-7").thinking).toBe("adaptive");
    expect(claudeProfile("claude-3-5-sonnet-20241022").thinking).toBe("none");

    const req = request({
      modelId: "claude-sonnet-4-5-20250929",
      messages: [msg({ role: "user", content: "Solve" })],
      params: {
        reasoning: { enabled: true, budgetTokens: 10_000 },
        maxTokens: 16_000,
        temperature: 0.5,
        topP: 0.98,
      },
    });
    const wire = anthropicAdapter.buildRequest(req, ctxFor());
    expect(wire.headers["anthropic-beta"]).toBeUndefined();
    const body = JSON.parse(wire.body!);
    expect(body.max_tokens).toBe(16_000);
    expect(body.thinking).toEqual({ type: "enabled", budget_tokens: 10_000 });
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBe(0.98);
    expect(req.dropped.some((d) => d.key === "temperature")).toBe(true);
  });

  it("adaptive always-on and between_tools off-switches (opus-5-5 / sonnet-5-5)", () => {
    const opusReq = request({
      modelId: "claude-opus-5-5",
      messages: [msg({ role: "user", content: "Hi" })],
      params: { reasoning: { enabled: false } },
    });
    const opusBody = JSON.parse(anthropicAdapter.buildRequest(opusReq, ctxFor()).body!);
    expect(opusBody.thinking.type).toBe("adaptive");
    expect(opusBody.output_config.effort).toBe("low");
    expect(opusReq.dropped.some((d) => d.key === "reasoning.enabled")).toBe(true);

    const sonnetReq = request({
      modelId: "claude-sonnet-5-5",
      messages: [msg({ role: "user", content: "Hi" })],
      params: { reasoning: { enabled: false } },
    });
    const sonnetBody = JSON.parse(anthropicAdapter.buildRequest(sonnetReq, ctxFor()).body!);
    expect(sonnetBody.thinking).toEqual({ type: "between_tools" });
  });

  it("automatic prompt caching places at most 4 breakpoints (last tool, last system, last 2 user turns) and respects promptCache: false", () => {
    const req = request({
      modelId: "claude-sonnet-4-5-20250929",
      system: "System prompt",
      tools: [
        { name: "tool_a", description: "A", parameters: { type: "object", properties: {} } },
        { name: "tool_b", description: "B", parameters: { type: "object", properties: {} } },
      ],
      messages: [
        msg({ role: "user", content: "Turn 1" }),
        msg({ role: "assistant", content: "Reply 1" }),
        msg({ role: "user", content: "Turn 2" }),
        msg({ role: "assistant", content: "Reply 2" }),
        msg({ role: "user", content: "Turn 3" }),
      ],
    });
    const body = JSON.parse(anthropicAdapter.buildRequest(req, ctxFor()).body!);
    expect(body.tools[0].cache_control).toBeUndefined();
    expect(body.tools[1].cache_control).toEqual({ type: "ephemeral" });
    expect(body.system[0].cache_control).toEqual({ type: "ephemeral" });
    // User turns are at indices 0, 2, 4 -> only 2 and 4 marked (total 4 breakpoints)
    expect(body.messages[0].content[0].cache_control).toBeUndefined();
    expect(body.messages[2].content[0].cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages[4].content[0].cache_control).toEqual({ type: "ephemeral" });

    const countCache = (obj: unknown): number => {
      if (!obj || typeof obj !== "object") return 0;
      if (Array.isArray(obj)) return obj.reduce((n, x) => n + countCache(x), 0);
      const rec = obj as Record<string, unknown>;
      return (rec.cache_control ? 1 : 0) + Object.values(rec).reduce<number>((n, v) => n + countCache(v), 0);
    };
    expect(countCache(body)).toBe(4);

    const noCacheBody = JSON.parse(
      anthropicAdapter.buildRequest({ ...req, params: { promptCache: false } }, ctxFor()).body!,
    );
    expect(countCache(noCacheBody)).toBe(0);
  });

  it("maps HTTP 402 and Anthropic billing errors to insufficient_credits", () => {
    const e402 = anthropicAdapter.parseError(402, JSON.stringify({ type: "error", error: { type: "payment_required", message: "Payment required" } }), {});
    expect(e402.code).toBe("insufficient_credits");
    expect(e402.retryable).toBe(false);

    const eBilling = anthropicAdapter.parseError(
      400,
      JSON.stringify({
        type: "error",
        error: { type: "invalid_request_error", message: "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing." },
      }),
      {},
    );
    expect(eBilling.code).toBe("insufficient_credits");
    expect(eBilling.retryable).toBe(false);
  });

  it("retry-once-on-400 override cache adapts from adaptive to legacy budget thinking and strips bad signatures", () => {
    const ctx = ctxFor();
    const firstReq = request({
      modelId: "claude-opus-4-7",
      messages: [msg({ role: "user", content: "Think" })],
      params: { reasoning: { enabled: true, effort: "high" } },
    });
    const firstBody = JSON.parse(anthropicAdapter.buildRequest(firstReq, ctx).body!);
    expect(firstBody.thinking.type).toBe("adaptive");

    const err1 = anthropicAdapter.parseError(
      400,
      JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "thinking.type adaptive is not supported by claude-opus-4-7" } }),
      {},
    );
    expect(err1.retryable).toBe(true);
    expect(err1.retryAfterMs).toBe(0);
    expect(anthropicOverrides("anthropic", "claude-opus-4-7")).toContain("legacyThinking");

    // Second identical 400 is not retried again
    const err2 = anthropicAdapter.parseError(
      400,
      JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "thinking.type adaptive is not supported by claude-opus-4-7" } }),
      {},
    );
    expect(err2.retryable).toBe(false);

    // Next request uses legacy budget_tokens
    const retryBody = JSON.parse(anthropicAdapter.buildRequest(firstReq, ctx).body!);
    expect(retryBody.thinking).toEqual({ type: "enabled", budget_tokens: 16_384 });
  });
});
