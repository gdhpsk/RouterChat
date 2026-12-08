import { afterEach, describe, expect, it } from "vitest";
import type { ModelInfo, ParamState } from "../../core/types";
import { defaultParamState } from "../../params/state";
import { buildChatRequest, collectParams, prepareHistory } from "../canonical";
import { errorFromHttp, errorFromObject, networkError } from "../errors";
import { formatModelRef, parseModelRef } from "../lookup";
import { defaultCaps } from "../models";
import { estimateCost, normalisePricing } from "../pricing";
import { ThinkTagSplitter, clampEffort, filterReasoningDetails } from "../reasoning";
import { setDeps } from "../runtime";
import { createToolIdMapper, sanitizeSchema } from "../toolschema";
import { fakeDeps } from "./helpers";

afterEach(() => setDeps(null));

function state(enabled: Record<string, unknown>): ParamState {
  const s = defaultParamState();
  for (const [k, v] of Object.entries(enabled)) {
    s.enabled[k] = true;
    s.values[k] = v;
  }
  return s;
}

describe("parseModelRef", () => {
  it("splits on the first colon only", () => {
    expect(parseModelRef("openrouter:openai/gpt-oss-120b:free")).toEqual({ providerId: "openrouter", modelId: "openai/gpt-oss-120b:free" });
    expect(parseModelRef("anthropic:claude-sonnet-4-5")).toEqual({ providerId: "anthropic", modelId: "claude-sonnet-4-5" });
  });
  it("resolves legacy bare ids to openrouter", () => {
    expect(parseModelRef("openai/gpt-4o")).toEqual({ providerId: "openrouter", modelId: "openai/gpt-4o" });
    expect(parseModelRef("openai/gpt-oss-120b:free")).toEqual({ providerId: "openrouter", modelId: "openai/gpt-oss-120b:free" });
  });
  it("treats an unknown prefix as part of a legacy id", () => {
    expect(parseModelRef("foo:bar")).toEqual({ providerId: "openrouter", modelId: "foo:bar" });
    expect(parseModelRef("Upper:case")).toEqual({ providerId: "openrouter", modelId: "Upper:case" });
  });
  it("knows configured custom provider ids", () => {
    setDeps(fakeDeps({ providers: [{ id: "my-vllm", kind: "openai-compatible", label: "vLLM", enabled: true, baseUrl: "http://10.0.0.2:8000/v1" }] }).deps);
    expect(parseModelRef("my-vllm:qwen:7b")).toEqual({ providerId: "my-vllm", modelId: "qwen:7b" });
    expect(formatModelRef("my-vllm", "qwen:7b")).toBe("my-vllm:qwen:7b");
  });
});

describe("collectParams", () => {
  const s = () =>
    state({ temperature: 0.7, top_k: 20, "provider.sort": "price", "plugin.web.engine": "exa", "reasoning.effort": "high", stop: ["END"] });

  it("OpenRouter: canonical + passthrough; web options only when web is on", () => {
    const r = collectParams(s(), "openrouter", undefined, true);
    expect(r.params).toEqual({ temperature: 0.7, topK: 20, reasoning: { effort: "high" }, stop: ["END"], webSearch: { enabled: true, engine: "exa" } });
    expect(r.passthrough).toEqual({ provider: { sort: "price" }, usage: { include: true } });
    expect(r.dropped).toEqual([]);
    expect(r.stream).toBe(true);
    const off = collectParams(s(), "openrouter", undefined, false);
    expect(off.params.webSearch).toBeUndefined();
    expect(off.dropped).toEqual([{ key: "plugin.web.engine", reason: "Web search is off for this chat" }]);
  });

  it("Groq: unsupported and OpenRouter-only params are dropped with reasons (always-on defaults silently)", () => {
    const r = collectParams(s(), "groq", undefined, true);
    expect(r.params).toEqual({ temperature: 0.7, reasoning: { effort: "high" }, stop: ["END"] });
    expect(r.passthrough).toEqual({});
    expect(r.dropped).toEqual([
      { key: "top_k", reason: "Groq doesn't support this parameter" },
      { key: "provider.sort", reason: "Only sent to OpenRouter" },
      { key: "plugin.web.engine", reason: "Only sent to OpenRouter" },
      { key: "web", reason: "Groq has no web search" },
    ]);
  });

  it("unknown model on a generic server: provider default set", () => {
    const r = collectParams(s(), "openai-compatible", undefined, false);
    expect(r.params.topK).toBe(20);
    expect(r.params.temperature).toBe(0.7);
  });

  it("known model caps gate params", () => {
    const model: ModelInfo = { id: "o3", name: "o3", ref: "openai:o3", providerId: "openai", caps: { ...defaultCaps(), params: ["maxTokens", "reasoning"], source: "openrouter-match", reasoning: { control: "effort", canDisable: false, visible: "summary" } } };
    const r = collectParams(state({ temperature: 0.3, max_tokens: 99, "reasoning.effort": "low" }), "openai", model, false);
    expect(r.params).toEqual({ maxTokens: 99, reasoning: { effort: "low" } });
    expect(r.dropped).toEqual([{ key: "temperature", reason: "This model doesn't support this parameter" }]);
  });

  it("tools JSON, tool choice and json_schema response format map to canonical", () => {
    const r = collectParams(
      state({
        tools: JSON.stringify([{ type: "function", function: { name: "f", description: "d", parameters: { type: "object", properties: {} } } }]),
        tool_choice: '{"type":"function","function":{"name":"f"}}',
        response_format: JSON.stringify({ type: "json_schema", json_schema: { name: "a", strict: true, schema: { type: "object" } } }),
        model_suffix: "nitro",
      }),
      "openrouter",
      undefined,
    );
    expect(r.tools).toEqual([{ name: "f", description: "d", parameters: { type: "object", properties: {} } }]);
    expect(r.params.toolChoice).toEqual({ name: "f" });
    expect(r.params.responseFormat).toEqual({ type: "json_schema", name: "a", schema: { type: "object" }, strict: true });
    expect(r.passthrough.$suffix).toBe(":nitro");
  });

  it("invalid JSON values throw ParamError", () => {
    expect(() => collectParams(state({ logit_bias: "{nope" }), "openrouter", undefined)).toThrow(/invalid JSON/);
  });
});

describe("buildChatRequest", () => {
  it("resolves legacy refs, merges harness + user tools, prepares history, parses extra body", () => {
    setDeps(fakeDeps().deps);
    const params = state({ tools: JSON.stringify([{ type: "function", function: { name: "read_file", parameters: {} } }, { type: "function", function: { name: "mine", parameters: {} } }]) });
    params.extraBody = '{"foo": 1}';
    const req = buildChatRequest({
      ref: "openai/gpt-4o",
      system: "S",
      messages: [
        { id: "1", convId: "c", parentId: null, seq: 1, role: "user", content: "hi", createdAt: 0 },
        { id: "2", convId: "c", parentId: "1", seq: 2, role: "assistant", content: "", createdAt: 0, pending: true },
      ],
      params,
      webSearch: false,
      tools: [{ name: "read_file", parameters: { type: "object" } }],
      convId: "c",
    });
    expect(req.ref).toBe("openrouter:openai/gpt-4o");
    expect(req.providerId).toBe("openrouter");
    expect(req.dialect).toBe("openai-chat");
    expect(req.tools.map((t) => t.name)).toEqual(["read_file", "mine"]);
    expect(req.messages.map((m) => m.id)).toEqual(["1"]);
    expect(req.extraBody).toEqual({ foo: 1 });
    expect(req.stream).toBe(true);
    expect(req.convId).toBe("c");
  });

  it("drops web search on the chat dialect for direct providers", () => {
    setDeps(fakeDeps({ providers: [{ id: "openai", kind: "openai", label: "OpenAI", enabled: true }] }).deps);
    const req = buildChatRequest({ ref: "openai:gpt-4o", system: "", messages: [], params: defaultParamState(), webSearch: true, tools: [] });
    // openai-responses is not registered in P03's tests → falls back to openai-chat
    expect(req.dialect).toBe("openai-chat");
    expect(req.params.webSearch).toBeUndefined();
    expect(req.dropped.map((d) => d.key)).toContain("web");
  });

  it("prepareHistory drops orphan tool results, notices and empty error rows", () => {
    const out = prepareHistory([
      { id: "n", convId: "c", parentId: null, seq: 0, role: "system", content: "Model switched", createdAt: 0, notice: true },
      { id: "t0", convId: "c", parentId: null, seq: 1, role: "tool", toolCallId: "zzz", content: "orphan", createdAt: 0 },
      { id: "e", convId: "c", parentId: null, seq: 2, role: "assistant", content: "", error: "boom", createdAt: 0 },
      { id: "a", convId: "c", parentId: null, seq: 3, role: "assistant", content: "", toolCalls: [{ id: "x", type: "function", function: { name: "f", arguments: "{}" } }], createdAt: 0 },
      { id: "t1", convId: "c", parentId: null, seq: 4, role: "tool", toolCallId: "x", content: "ok", createdAt: 0 },
    ]);
    expect(out.map((m) => m.id)).toEqual(["a", "t1"]);
  });
});

describe("pricing", () => {
  it("normalises OpenRouter per-token strings to USD per 1M", () => {
    expect(normalisePricing({ prompt: "0.000003", completion: "0.000015", request: "0", image: "0.001", input_cache_read: "0.0000003" })).toEqual({
      input: 3,
      output: 15,
      cacheRead: 0.3,
      image: 0.001,
    });
    expect(normalisePricing({ prompt: "-1", completion: "-1" })).toBeUndefined();
  });

  it("estimates cost with cache reads/writes; local is $0; unknown prices give undefined", () => {
    const m: ModelInfo = { id: "x", name: "x", ref: "a:x", providerId: "a", caps: defaultCaps(), price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
    expect(estimateCost({ promptTokens: 1000, cachedTokens: 200, cacheWriteTokens: 100, completionTokens: 500 }, m)).toBeCloseTo(0.010035, 9);
    expect(estimateCost({ promptTokens: 1000, completionTokens: 10 }, { ...m, local: true })).toBe(0);
    expect(estimateCost({ promptTokens: 1000 }, { ...m, price: undefined })).toBeUndefined();
    expect(estimateCost({}, m)).toBeUndefined();
  });
});

describe("errors", () => {
  it("maps status codes and messages", () => {
    expect(errorFromHttp(402, '{"error":{"message":"Insufficient credits","code":402}}').code).toBe("insufficient_credits");
    expect(errorFromHttp(400, '{"error":{"message":"This endpoint\'s maximum context length is 8192 tokens"}}').code).toBe("context_length");
    const rl = errorFromHttp(429, '{"error":{"message":"slow down"}}', [["Retry-After", "7"]]);
    expect([rl.code, rl.retryable, rl.retryAfterMs]).toEqual(["rate_limit", true, 7000]);
    expect(errorFromHttp(429, '{"error":{"type":"insufficient_quota","message":"You exceeded your current quota"}}').code).toBe("insufficient_credits");
    expect(errorFromHttp(529, '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}').code).toBe("overloaded");
    expect(errorFromHttp(401, '{"error":{"message":"Invalid API key"}}').code).toBe("auth");
    expect(errorFromHttp(503, "<html>Service Unavailable</html>").code).toBe("overloaded");
    expect(errorFromHttp(400, '{"error":{"code":"INVALID_ARGUMENT","status":"INVALID_ARGUMENT","message":"bad"}}').code).toBe("invalid_request");
    expect(errorFromObject({ error: { code: 429, message: "Rate limit exceeded" } }, null).code).toBe("rate_limit");
    expect(networkError("No data from the server for 300s").code).toBe("timeout");
    expect(networkError("connection refused").code).toBe("network");
  });
});

describe("reasoning helpers", () => {
  it("ThinkTagSplitter handles tags split at every position", () => {
    const text = "  <think>abc</think>\n\ndef";
    for (let i = 1; i < text.length; i++) {
      const s = new ThinkTagSplitter();
      const a = s.push(text.slice(0, i));
      const b = s.push(text.slice(i));
      const c = s.end();
      expect(a.reasoning + b.reasoning + c.reasoning).toBe("abc");
      expect(a.content + b.content + c.content).toBe("def");
    }
  });

  it("content without a leading think block passes through", () => {
    const s = new ThinkTagSplitter();
    expect(s.push("Hello <think>").content).toBe("Hello <think>");
  });

  it("filters foreign reasoning details", () => {
    const d = [{ type: "reasoning.text" as const, text: "t", signature: "s", format: "anthropic-claude-v1" as const }];
    expect(filterReasoningDetails({ stats: { providerId: "anthropic" }, reasoningDetails: d }, "anthropic")).toEqual(d);
    expect(filterReasoningDetails({ stats: { providerId: "openrouter" }, reasoningDetails: d }, "anthropic")).toEqual([]);
    expect(filterReasoningDetails({ reasoningDetails: d }, "openrouter")).toEqual(d);
  });

  it("clamps efforts to the nearest allowed value", () => {
    expect(clampEffort("xhigh", ["low", "medium", "high"])).toBe("high");
    expect(clampEffort("minimal", ["low", "medium", "high"])).toBe("low");
    expect(clampEffort("medium", ["low", "high"])).toBe("high");
    expect(clampEffort("high", undefined)).toBe("high");
  });
});

describe("toolschema", () => {
  it("strips $schema, inlines $refs, and sanitises for Gemini", () => {
    const schema = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      properties: { a: { $ref: "#/$defs/A" }, title: { type: ["string", "null"], default: "x" } },
      $defs: { A: { type: "object", properties: { b: { type: "integer" } }, additionalProperties: false } },
    };
    expect(sanitizeSchema(schema, "openai")).toEqual({
      type: "object",
      properties: { a: { type: "object", properties: { b: { type: "integer" } }, additionalProperties: false }, title: { type: ["string", "null"], default: "x" } },
    });
    expect(sanitizeSchema(schema, "gemini")).toEqual({
      type: "object",
      properties: { a: { type: "object", properties: { b: { type: "integer" } } }, title: { type: "string", nullable: true } },
    });
  });

  it("tool id mapper is stable and collision-free", () => {
    const map = createToolIdMapper("mistral9");
    const a = map("toolu_aaaaaaaaaaaa");
    expect(map("toolu_aaaaaaaaaaaa")).toBe(a);
    expect(map("abcDEF123")).toBe("abcDEF123");
    const ids = new Set(Array.from({ length: 200 }, (_, i) => map(`call_${i}`)));
    expect(ids.size).toBe(200);
  });
});
