import { describe, expect, it } from "vitest";
import type { ChatMessage, ProviderKind } from "../../core/types";
import { makeContext } from "../context";
import { DEF_BY_KIND } from "../defs";
import { OpenAIChatParser, openaiChatAdapter, toChatMessages } from "../dialects/openai-chat";
import { ProviderError, type ChatRequest } from "../types";
import { runFixture } from "./helpers";
import deepseekTools from "../__fixtures__/openai-chat/deepseek-tools.sse?raw";
import groqReasoning from "../__fixtures__/openai-chat/groq-reasoning.sse?raw";
import midstreamError from "../__fixtures__/openai-chat/midstream-error.sse?raw";
import mistralChunks from "../__fixtures__/openai-chat/mistral-chunks.sse?raw";
import orReasoning from "../__fixtures__/openai-chat/openrouter-reasoning.sse?raw";
import parallelTools from "../__fixtures__/openai-chat/parallel-tools.sse?raw";
import thinkSplit from "../__fixtures__/openai-chat/think-split.sse?raw";

const parser = (kind: ProviderKind) => new OpenAIChatParser(DEF_BY_KIND[kind].quirks);

let seq = 0;
function msg(p: Partial<ChatMessage> & Pick<ChatMessage, "role">): ChatMessage {
  seq++;
  return { id: `m${seq}`, convId: "c", parentId: null, seq, content: "", createdAt: 0, ...p };
}

function request(p: Partial<ChatRequest> & Pick<ChatRequest, "providerId" | "messages">): ChatRequest {
  return {
    ref: `${p.providerId}:model`,
    modelId: "model",
    model: undefined,
    dialect: "openai-chat",
    system: "",
    tools: [],
    params: {},
    passthrough: {},
    extraBody: {},
    stream: true,
    dropped: [],
    ...p,
  };
}

describe("openai-chat stream normalisation (golden fixtures)", () => {
  it("OpenRouter: text + reasoning + reasoning_details + usage.cost + comment → status", () => {
    const acc = runFixture(parser("openrouter"), orReasoning);
    expect(acc.content).toBe("Hello world!");
    expect(acc.reasoning).toBe("Let me think about it.");
    expect(acc.reasoningDetails).toEqual([
      { type: "reasoning.text", text: "Let me think", format: "anthropic-claude-v1", index: 0 },
      { type: "reasoning.text", text: " about it.", signature: "sig123", format: "anthropic-claude-v1", index: 0 },
    ]);
    expect(acc.statuses).toEqual(["Processing…", "Processing…"]);
    expect(acc.meta).toEqual({
      model: "anthropic/claude-sonnet-4.5",
      provider: "Anthropic",
      generationId: "gen-1",
      finishReason: "stop",
      nativeFinishReason: "end_turn",
      promptTokens: 12,
      completionTokens: 20,
      cachedTokens: 4,
      reasoningTokens: 8,
      cost: 0.000336,
    });
  });

  it("parallel tool calls accumulate by index (no blank lines between events)", () => {
    const acc = runFixture(parser("openai"), parallelTools);
    expect(acc.content).toBe("");
    expect(acc.toolCalls).toEqual([
      { id: "call_a", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
      { id: "call_b", type: "function", function: { name: "get_time", arguments: '{"tz":"CET"}' } },
    ]);
    expect(acc.meta.finishReason).toBe("tool_calls");
    expect(acc.meta.promptTokens).toBe(50);
    expect(acc.meta.cost).toBeUndefined();
  });

  it("DeepSeek: reasoning_content + tools, hidden reasoning detail for echo, cache-hit tokens", () => {
    const acc = runFixture(parser("deepseek"), deepseekTools);
    expect(acc.reasoning).toBe("Need the file. Call read_file.");
    expect(acc.toolCalls).toEqual([{ id: "call_0_x", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }]);
    expect(acc.reasoningDetails).toEqual([{ type: "reasoning.text", text: "Need the file. Call read_file.", format: "deepseek-reasoning-content" }]);
    expect(acc.meta.cachedTokens).toBe(64);
    expect(acc.meta.reasoningTokens).toBe(12);
  });

  it("Groq: parsed reasoning field and x_groq.usage fallback", () => {
    const acc = runFixture(parser("groq"), groqReasoning);
    expect(acc.reasoning).toBe("The user wants a number.");
    expect(acc.content).toBe("42");
    expect(acc.meta.promptTokens).toBe(10);
    expect(acc.meta.completionTokens).toBe(5);
    expect(acc.meta.finishReason).toBe("stop");
  });

  it("Mistral: content chunk arrays split into thinking and text", () => {
    const acc = runFixture(parser("mistral"), mistralChunks);
    expect(acc.reasoning).toBe("Step one. Step two.");
    expect(acc.content).toBe("Final answer.");
    expect(acc.meta.completionTokens).toBe(12);
  });

  it("<think> tags split across events; later literal tags stay in content", () => {
    const acc = runFixture(parser("openai-compatible"), thinkSplit);
    expect(acc.reasoning).toBe("I should greet.");
    expect(acc.content).toBe("Hi there! I can write <think> tags too.");
  });

  it("mid-stream error object throws a ProviderError after partial content", () => {
    const p = parser("openrouter");
    const events = midstreamError.split("\n").filter((l) => l.startsWith("data:")).map((l) => ({ data: l.slice(6) }));
    const first = p.push(events[0]);
    expect(first.find((o) => "delta" in o)).toEqual({ delta: { content: "Partial" } });
    let err: unknown;
    try {
      p.push(events[1]);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ProviderError);
    const pe = err as ProviderError;
    expect(pe.status).toBe(502);
    expect(pe.code).toBe("server");
    expect(pe.retryable).toBe(true);
    expect(pe.message).toContain("Provider returned error");
  });

  it("non-streaming responses go through the same normalisation", () => {
    const req = request({ providerId: "deepseek", messages: [], stream: false });
    const outs = openaiChatAdapter.parseResponse(
      {
        id: "r1",
        model: "deepseek-reasoner",
        choices: [{ index: 0, message: { role: "assistant", content: "Done", reasoning_content: "Thought", tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 4 },
      },
      req,
    );
    const delta = outs.filter((o) => "delta" in o);
    expect(delta[0]).toEqual({ delta: { content: "Done", reasoning: "Thought", toolCalls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }] } });
    expect(outs).toContainEqual({ meta: { model: "deepseek-reasoner", generationId: "r1", promptTokens: 3, completionTokens: 4, finishReason: "stop" } });
    expect(outs).toContainEqual({ delta: { reasoningDetails: [{ type: "reasoning.text", text: "Thought", format: "deepseek-reasoning-content" }] } });
  });
});

describe("openai-chat history conversion", () => {
  const img = "data:image/png;base64,AAAA";

  it("tool images become a follow-up user message, cancelled calls get a synthetic result, foreign reasoning is filtered", () => {
    const messages = [
      msg({ role: "user", content: "Look", attachments: [{ id: "a1", kind: "image", name: "x.png", mime: "image/png", size: 4, dataUrl: img }] }),
      msg({
        role: "assistant",
        content: "",
        stats: { providerId: "openrouter" },
        toolCalls: [
          { id: "call_1", type: "function", function: { name: "view_image", arguments: '{"path":"a.png"}' } },
          { id: "call_2", type: "function", function: { name: "run_command", arguments: '{"command":"ls"}' } },
        ],
        reasoningDetails: [{ type: "reasoning.encrypted", data: "enc", format: "openai-responses-v1" }],
      }),
      msg({ role: "tool", toolCallId: "call_1", toolName: "view_image", content: "Image shown below", toolImages: [img] }),
      msg({ role: "assistant", content: "Done", stats: { providerId: "anthropic" }, reasoningDetails: [{ type: "reasoning.text", text: "x", signature: "s", format: "anthropic-claude-v1" }] }),
      msg({ role: "user", content: "Thanks" }),
    ];
    const req = request({ providerId: "openrouter", system: "Be brief.", messages });
    const out = toChatMessages(req, { kind: "openrouter", quirks: DEF_BY_KIND.openrouter.quirks, def: DEF_BY_KIND.openrouter });
    expect(out).toEqual([
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: img } }] },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "view_image", arguments: '{"path":"a.png"}' } },
          { id: "call_2", type: "function", function: { name: "run_command", arguments: '{"command":"ls"}' } },
        ],
        reasoning_details: [{ type: "reasoning.encrypted", data: "enc", format: "openai-responses-v1" }],
      },
      { role: "tool", tool_call_id: "call_1", content: "Image shown below" },
      { role: "tool", tool_call_id: "call_2", content: "No result: this tool call was cancelled or not answered." },
      { role: "user", content: [{ type: "text", text: "[Images returned by tools: view_image]" }, { type: "image_url", image_url: { url: img } }] },
      { role: "assistant", content: "Done" },
      { role: "user", content: "Thanks" },
    ]);
  });

  it("DeepSeek with tools echoes reasoning_content of its own turns only", () => {
    const messages = [
      msg({ role: "user", content: "Q" }),
      msg({ role: "assistant", content: "A1", stats: { providerId: "deepseek" }, reasoning: "visible", reasoningDetails: [{ type: "reasoning.text", text: "R1", format: "deepseek-reasoning-content" }] }),
      msg({ role: "user", content: "Q2" }),
      msg({ role: "assistant", content: "A2", stats: { providerId: "openrouter" }, reasoning: "other provider" }),
      msg({ role: "user", content: "Q3" }),
    ];
    const req = request({ providerId: "deepseek", messages, tools: [{ name: "f", parameters: { type: "object", properties: {} } }] });
    const out = toChatMessages(req, { kind: "deepseek", quirks: DEF_BY_KIND.deepseek.quirks, def: DEF_BY_KIND.deepseek });
    expect(out[1]).toEqual({ role: "assistant", content: "A1", reasoning_content: "R1" });
    expect(out[3]).toEqual({ role: "assistant", content: "A2", reasoning_content: "" });
  });

  it("Mistral tool-call ids are remapped consistently to 9 alphanumerics", () => {
    const messages = [
      msg({ role: "user", content: "Q" }),
      msg({ role: "assistant", content: "", toolCalls: [{ id: "toolu_01ABCDEF", type: "function", function: { name: "f", arguments: "{}" } }] }),
      msg({ role: "tool", toolCallId: "toolu_01ABCDEF", content: "ok" }),
    ];
    const req = request({ providerId: "mistral", messages });
    const out = toChatMessages(req, { kind: "mistral", quirks: DEF_BY_KIND.mistral.quirks, def: DEF_BY_KIND.mistral });
    const id = ((out[1].tool_calls as { id: string }[])[0]).id;
    expect(id).toMatch(/^[a-zA-Z0-9]{9}$/);
    expect(out[2].tool_call_id).toBe(id);
  });

  it("PDFs are inlined as text (or noted) for providers that can't read them", () => {
    const messages = [
      msg({
        role: "user",
        content: "Summarise",
        attachments: [
          { id: "p1", kind: "pdf", name: "a.pdf", mime: "application/pdf", size: 10, dataUrl: "data:application/pdf;base64,AA", text: "PDF TEXT" },
          { id: "p2", kind: "pdf", name: "b.pdf", mime: "application/pdf", size: 10, dataUrl: "data:application/pdf;base64,AA" },
        ],
      }),
    ];
    const groq = toChatMessages(request({ providerId: "groq", messages }), { kind: "groq", quirks: DEF_BY_KIND.groq.quirks, def: DEF_BY_KIND.groq });
    expect(groq[0].content).toBe('Summarise\n\n<file name="a.pdf">\nPDF TEXT\n</file>\n\n[PDF "b.pdf" not sent: this provider can\'t read PDFs]');
    const or = toChatMessages(request({ providerId: "openrouter", messages }), { kind: "openrouter", quirks: DEF_BY_KIND.openrouter.quirks, def: DEF_BY_KIND.openrouter });
    expect((or[0].content as unknown[]).length).toBe(3);
  });
});

describe("openai-chat buildRequest", () => {
  it("OpenRouter body: canonical params, passthrough, web plugin, suffix, extra body last, headers", () => {
    const cfg = { id: "openrouter", kind: "openrouter" as const, label: "OpenRouter", enabled: true, headers: { "X-Title": "RouterChat" } };
    const ctx = makeContext(cfg, DEF_BY_KIND.openrouter);
    const req = request({
      providerId: "openrouter",
      modelId: "anthropic/claude-sonnet-4.5",
      ref: "openrouter:anthropic/claude-sonnet-4.5",
      system: "Sys",
      messages: [msg({ role: "user", content: "Hi" })],
      tools: [{ name: "read_file", description: "Read", parameters: { $schema: "x", type: "object", properties: { path: { type: "string" } } } }],
      params: { temperature: 0.5, maxTokens: 100, reasoning: { effort: "high" }, webSearch: { enabled: true, engine: "exa", maxResults: 3 }, toolChoice: "auto" },
      passthrough: { provider: { sort: "price" }, plugins: [{ id: "web" }, { id: "response-healing" }], $suffix: ":nitro", usage: { include: true } },
      extraBody: { temperature: 0.9, transforms: null },
    });
    const wire = openaiChatAdapter.buildRequest(req, ctx);
    expect(wire.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(wire.framing).toBe("sse-lines");
    expect(wire.auth).toEqual({ providerId: "openrouter", style: { type: "bearer" } });
    expect(wire.headers["X-Title"]).toBe("RouterChat");
    expect(JSON.stringify(wire.headers)).not.toMatch(/authorization/i);
    const body = JSON.parse(wire.body!);
    expect(body.model).toBe("anthropic/claude-sonnet-4.5:nitro");
    expect(body.temperature).toBe(0.9);
    expect(body.max_tokens).toBe(100);
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.provider).toEqual({ sort: "price" });
    expect(body.usage).toEqual({ include: true });
    expect(body.plugins).toEqual([{ id: "web", engine: "exa", max_results: 3 }, { id: "response-healing" }]);
    expect(body.tools).toEqual([{ type: "function", function: { name: "read_file", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } } }]);
    expect(body.tool_choice).toBe("auto");
    expect(body.stream).toBe(true);
    // Claude via OpenRouter: cache breakpoints on system + last user turn
    expect(body.messages[0]).toEqual({ role: "system", content: [{ type: "text", text: "Sys", cache_control: { type: "ephemeral" } }] });
    expect(body.messages[1].content[0].cache_control).toEqual({ type: "ephemeral" });
  });

  it("OpenAI direct: max_completion_tokens, stream usage option, effort clamped, safety_identifier", () => {
    const cfg = { id: "openai", kind: "openai" as const, label: "OpenAI", enabled: true };
    const ctx = makeContext(cfg, DEF_BY_KIND.openai);
    const model = { id: "o3", name: "o3", ref: "openai:o3", providerId: "openai", caps: { input: ["text"], output: ["text"], tools: true, toolChoice: true, parallelTools: true, reasoning: { control: "effort", efforts: ["low", "medium", "high"], canDisable: false, visible: "summary" }, structured: null, webSearch: null, promptCaching: null, params: null, source: "override" } } as ChatRequest["model"];
    const req = request({ providerId: "openai", modelId: "o3", model, messages: [msg({ role: "user", content: "Hi" })], params: { maxTokens: 50, reasoning: { effort: "xhigh" }, user: "u1" } });
    const body = JSON.parse(openaiChatAdapter.buildRequest(req, ctx).body!);
    expect(body.max_completion_tokens).toBe(50);
    expect(body.max_tokens).toBeUndefined();
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.reasoning_effort).toBe("high");
    expect(body.safety_identifier).toBe("u1");
  });

  it("DeepSeek thinking toggle and Mistral random_seed", () => {
    const ds = makeContext({ id: "deepseek", kind: "deepseek", label: "DeepSeek", enabled: true }, DEF_BY_KIND.deepseek);
    const b1 = JSON.parse(openaiChatAdapter.buildRequest(request({ providerId: "deepseek", messages: [], params: { reasoning: { enabled: false } } }), ds).body!);
    expect(b1.thinking).toEqual({ type: "disabled" });
    const b2 = JSON.parse(openaiChatAdapter.buildRequest(request({ providerId: "deepseek", messages: [], params: { reasoning: { effort: "medium" } } }), ds).body!);
    expect(b2.thinking).toEqual({ type: "enabled" });
    expect(b2.reasoning_effort).toBe("high");
    const mi = makeContext({ id: "mistral", kind: "mistral", label: "Mistral", enabled: true }, DEF_BY_KIND.mistral);
    const b3 = JSON.parse(openaiChatAdapter.buildRequest(request({ providerId: "mistral", messages: [], params: { seed: 7 } }), mi).body!);
    expect(b3.random_seed).toBe(7);
    expect(b3.seed).toBeUndefined();
  });

  it("parseError maps HTTP 402 to insufficient_credits", () => {
    const e = openaiChatAdapter.parseError(402, JSON.stringify({ error: { code: 402, message: "Insufficient credits. Add more using https://openrouter.ai/credits" } }), {});
    expect(e.code).toBe("insufficient_credits");
    expect(e.retryable).toBe(false);
  });
});
