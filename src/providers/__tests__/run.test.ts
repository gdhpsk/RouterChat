import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MessageStats, ModelInfo } from "../../core/types";
import { defaultParamState } from "../../params/state";
import { fetchBinary, providers, resetProviders } from "../index";
import { setSecretBackend, tauriSecrets } from "../keys";
import { defaultCaps } from "../models";
import { loadAdapter } from "../registry";
import { setDeps } from "../runtime";
import { setNetBackend, tauriBackend } from "../transport";
import { ProviderError, type ChatRequest, type RunModelArgs } from "../types";
import { applyDelta, emptyAcc, fakeDeps, fakeNet, fakeSecrets, json, sseToNetEvents } from "./helpers";
import orReasoning from "../__fixtures__/openai-chat/openrouter-reasoning.sse?raw";
import parallelTools from "../__fixtures__/openai-chat/parallel-tools.sse?raw";

function req(ref = "openrouter:anthropic/claude-sonnet-4.5", extra: Partial<Parameters<typeof providers.buildChatRequest>[0]> = {}): ChatRequest {
  return providers.buildChatRequest({
    ref,
    system: "",
    messages: [{ id: "u", convId: "c", parentId: null, seq: 1, role: "user", content: "Hi", createdAt: 0 }],
    params: defaultParamState(),
    webSearch: false,
    tools: [],
    ...extra,
  });
}

function collect(r: ChatRequest, signal = new AbortController().signal) {
  const acc = emptyAcc();
  const statuses: string[] = [];
  const metas: Partial<MessageStats>[] = [];
  const args: RunModelArgs = {
    request: r,
    signal,
    onDelta: (d) => applyDelta(acc, d),
    onMeta: (m) => {
      metas.push(m);
      Object.assign(acc.meta, m);
    },
    onStatus: (s) => statuses.push(s),
  };
  return { args, acc, statuses, metas };
}

beforeEach(() => {
  resetProviders();
  setDeps(fakeDeps({ providers: [{ id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true }, { id: "openai", kind: "openai", label: "OpenAI", enabled: true }, { id: "ollama", kind: "ollama", label: "Ollama", enabled: true }] }).deps);
  setSecretBackend(fakeSecrets({ openrouter: "k" }));
});
afterEach(() => {
  resetProviders();
  setNetBackend(tauriBackend);
  setSecretBackend(tauriSecrets);
});

describe("runModel", () => {
  it("streams through the adapter, reports provider meta and comment status, returns a redacted debug request", async () => {
    const net = fakeNet(() => ({ stream: sseToNetEvents(orReasoning) }));
    setNetBackend(net.backend);
    const c = collect(req());
    const res = await providers.runModel(c.args);
    expect(c.acc.content).toBe("Hello world!");
    expect(c.acc.meta).toMatchObject({ ref: "openrouter:anthropic/claude-sonnet-4.5", providerId: "openrouter", dialect: "openai-chat", provider: "Anthropic", cost: 0.000336 });
    expect(c.acc.meta.costEstimated).toBeUndefined();
    expect(c.statuses).toContain("Processing…");
    const dbg = res.request as { url: string; headers: Record<string, string> };
    expect(dbg.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(dbg.headers.Authorization).toBe("Bearer <from Credential Manager>");
    expect(net.requests[0].framing).toBe("sse-lines");
    expect(net.requests[0].auth).toEqual({ providerId: "openrouter", style: { type: "bearer" } });
  });

  it("retries 429 before the first delta and reports the countdown", async () => {
    let n = 0;
    const net = fakeNet(() => {
      n++;
      if (n === 1)
        return { stream: [{ t: "open", status: 429, headers: [] }, { t: "error", status: 429, message: "HTTP 429", body: '{"error":{"message":"Rate limited"}}', retryAfterMs: 20 }] };
      return { stream: sseToNetEvents(orReasoning) };
    });
    setNetBackend(net.backend);
    const c = collect(req());
    await providers.runModel(c.args);
    expect(n).toBe(2);
    expect(c.statuses[0]).toBe("Rate limited · retrying in 1s");
    expect(c.statuses).toContain("Rate limited · retrying…");
    expect(c.acc.content).toBe("Hello world!");
  });

  it("does not retry after the first delta", async () => {
    let n = 0;
    const net = fakeNet(() => {
      n++;
      return {
        stream: [
          { t: "open", status: 200, headers: [] },
          { t: "events", events: [{ data: '{"choices":[{"delta":{"content":"Part"}}]}' }] },
          { t: "error", status: null, message: "Stream interrupted: connection reset" },
        ],
      };
    });
    setNetBackend(net.backend);
    const c = collect(req());
    await expect(providers.runModel(c.args)).rejects.toMatchObject({ code: "network" });
    expect(n).toBe(1);
    expect(c.acc.content).toBe("Part");
  });

  it("does not retry non-retryable errors and maps 402", async () => {
    let n = 0;
    setNetBackend(fakeNet(() => (n++, { stream: [{ t: "open", status: 402, headers: [] }, { t: "error", status: 402, message: "HTTP 402", body: '{"error":{"code":402,"message":"Insufficient credits"}}' }] })).backend);
    const err = await providers.runModel(collect(req()).args).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.code).toBe("insufficient_credits");
    expect(n).toBe(1);
  });

  it("abort cancels the Rust stream and rejects with AbortError", async () => {
    const net = fakeNet(() => ({ stream: [{ t: "open", status: 200, headers: [] }, ...Array.from({ length: 50 }, () => ({ t: "comment" as const, text: "keepalive" }))] }));
    setNetBackend(net.backend);
    const ctrl = new AbortController();
    const c = collect(req(), ctrl.signal);
    const p = providers.runModel(c.args);
    await Promise.resolve();
    await Promise.resolve();
    ctrl.abort();
    const err = await p.catch((e) => e);
    expect(err.name).toBe("AbortError");
    expect(net.cancelled.length).toBe(1);
  });

  it("estimates cost from catalog prices when the provider reports none", async () => {
    setNetBackend(fakeNet(() => ({ stream: sseToNetEvents(parallelTools) })).backend);
    const model: ModelInfo = { id: "gpt-4o", name: "GPT-4o", ref: "openai:gpt-4o", providerId: "openai", caps: defaultCaps(), price: { input: 2.5, output: 10 } };
    setSecretBackend(fakeSecrets({ openai: "k" }));
    const r = { ...req("openai:gpt-4o"), model };
    const c = collect(r);
    await providers.runModel(c.args);
    expect(c.acc.toolCalls.length).toBe(2);
    expect(c.acc.meta.cost).toBeCloseTo((50 * 2.5 + 30 * 10) / 1e6, 12);
    expect(c.acc.meta.costEstimated).toBe(true);
  });

  it("local server connection failures are not retried", async () => {
    let n = 0;
    setNetBackend(fakeNet(() => (n++, { throws: "error sending request: connection refused" })).backend);
    const err = await providers.runModel(collect(req("ollama:qwen3:8b")).args).catch((e) => e);
    expect(err.code).toBe("network");
    expect(n).toBe(1);
  });

  it("falls back to the next registered dialect; none → 'Dialect not available'", async () => {
    setSecretBackend(fakeSecrets({ openai: "k" }));
    const r = req("openai:gpt-4o");
    expect(r.dialect).toBe("openai-chat");
    const forced = { ...r, dialect: "openai-responses" as const };
    const net = fakeNet(() => ({ stream: sseToNetEvents(parallelTools) }));
    setNetBackend(net.backend);
    await providers.runModel(collect(forced).args);
    expect(net.requests[0].url).toBe("https://api.openai.com/v1/chat/completions");
    const anth = { ...req("anthropic:claude-x") };
    const err = await providers.runModel(collect(anth).args).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toBe("Dialect not available");
    expect(err.code).toBe("invalid_request");
  });

  it("registerDialect makes a dialect available", async () => {
    providers.registerDialect("anthropic", async () => ({
      dialect: "anthropic",
      buildRequest: (_r, ctx) => ({ url: ctx.baseUrl + "/messages", method: "POST", headers: {}, body: "{}", framing: "sse", auth: { providerId: ctx.cfg.id, style: ctx.def.auth }, debugBody: {} }),
      createParser: () => ({ push: (ev) => [{ delta: { content: ev.data } }], end: () => [] }),
      parseResponse: () => [],
      parseError: (s) => new ProviderError(`HTTP ${s}`, s, "unknown", false, null),
    }));
    setSecretBackend(fakeSecrets({ anthropic: "k" }));
    const net = fakeNet(() => ({ stream: [{ t: "open", status: 200, headers: [] }, { t: "events", events: [{ event: "x", data: "hello" }] }, { t: "end", bytes: 5 }] }));
    setNetBackend(net.backend);
    const c = collect(req("anthropic:claude-x"));
    await providers.runModel(c.args);
    expect(c.acc.content).toBe("hello");
    expect(net.requests[0].url).toBe("https://api.anthropic.com/v1/messages");
    expect(net.requests[0].auth).toEqual({ providerId: "anthropic", style: { type: "header", name: "x-api-key" } });
    expect(net.requests[0].headers).toEqual([]);
  });
});

describe("runUtility, previewWire, fetchBinary", () => {
  it("runUtility sends a small non-streaming request and returns the trimmed text", async () => {
    const net = fakeNet(() => json(200, { id: "g", choices: [{ message: { role: "assistant", content: "  Weekend trip plan \n" }, finish_reason: "stop" }] }));
    setNetBackend(net.backend);
    const t = await providers.runUtility("openrouter:openai/gpt-4o-mini", "Write a title", [{ role: "user", content: "plan a trip" }], { maxTokens: 24 });
    expect(t).toBe("Weekend trip plan");
    const body = JSON.parse(net.requests[0].body!);
    expect(body.stream).toBe(false);
    expect(body.max_tokens).toBe(24);
    expect(body.messages).toEqual([{ role: "system", content: "Write a title" }, { role: "user", content: "plan a trip" }]);
  });

  it("runUtility throws on an empty reply", async () => {
    setNetBackend(fakeNet(() => json(200, { choices: [{ message: { content: "" } }] })).backend);
    await expect(providers.runUtility("openrouter:x/y", "s", [{ role: "user", content: "u" }], { maxTokens: 10 })).rejects.toThrow(/empty reply/);
  });

  it("previewWire builds the wire request synchronously without the key", async () => {
    await loadAdapter("openai-chat");
    const w = providers.previewWire(req());
    expect(w.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(JSON.stringify(w.headers)).not.toMatch(/authorization/i);
    expect((w.debugBody as { model: string }).model).toBe("anthropic/claude-sonnet-4.5");
  });

  it("fetchBinary returns base64 and mime", async () => {
    const net = fakeNet(() => ({ status: 200, body: "PNGDATA", headers: [["Content-Type", "image/png; charset=binary"]] }));
    setNetBackend(net.backend);
    const r = await fetchBinary("https://example.com/a.png");
    expect(r).toEqual({ status: 200, mime: "image/png", base64: btoa("PNGDATA") });
    expect(net.requests[0].responseType).toBe("base64");
    expect(net.requests[0].auth).toBeNull();
  });
});
