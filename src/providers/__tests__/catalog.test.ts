import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ModelInfo, ProviderConfig, ProviderKind } from "../../core/types";
import { buildOrIndex, catalogStore, enrichFromOpenRouter, normaliseSlug } from "../catalog";
import { DEF_BY_KIND } from "../defs";
import { providers, resetProviders, whenIdle } from "../index";
import { setSecretBackend, tauriSecrets } from "../keys";
import { makeModel, modelFromOpenRouterEntry } from "../models";
import { setNetBackend, tauriBackend, type NetRequest } from "../transport";
import { fakeDeps, fakeNet, fakeSecrets, json, type FakeReply } from "./helpers";

const OR_CFG: ProviderConfig = { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true };

const OR_ENTRIES = [
  { id: "anthropic/claude-sonnet-4.5", name: "Anthropic: Claude Sonnet 4.5", context_length: 1000000, pricing: { prompt: "0.000003", completion: "0.000015" }, supported_parameters: ["tools", "reasoning", "temperature", "top_k", "max_tokens"], architecture: { input_modalities: ["text", "image", "file"], output_modalities: ["text"] } },
  { id: "openai/gpt-4o", name: "OpenAI: GPT-4o", context_length: 128000, pricing: { prompt: "0.0000025", completion: "0.00001" }, supported_parameters: ["tools", "temperature", "logit_bias", "max_tokens"] },
  { id: "openai/gpt-4o-2024-08-06", name: "OpenAI: GPT-4o (2024-08-06)", context_length: 128000, pricing: { prompt: "0.0000025", completion: "0.00001" }, supported_parameters: ["tools"] },
  { id: "openai/gpt-oss-120b", name: "OpenAI: gpt-oss-120b", hugging_face_id: "openai/gpt-oss-120b", context_length: 131072, pricing: { prompt: "0.0000001", completion: "0.0000005" }, supported_parameters: ["tools", "reasoning", "temperature", "top_k", "max_tokens"] },
  { id: "openai/gpt-oss-120b:free", name: "OpenAI: gpt-oss-120b (free)", context_length: 131072, pricing: { prompt: "0", completion: "0" }, supported_parameters: ["tools"] },
  { id: "meta-llama/llama-3.3-70b-instruct", name: "Meta: Llama 3.3 70B Instruct", hugging_face_id: "meta-llama/Llama-3.3-70B-Instruct", context_length: 131072, supported_parameters: ["tools", "temperature"] },
  { id: "mistralai/mistral-large-2411", name: "Mistral Large 2411", context_length: 131072, supported_parameters: ["tools"] },
  { id: "mistralai/mistral-large", name: "Mistral Large", context_length: 128000, supported_parameters: ["tools"] },
  { id: "x-ai/grok-4", name: "xAI: Grok 4", context_length: 256000, supported_parameters: ["tools", "reasoning"] },
  { id: "google/gemini-2.5-pro", name: "Google: Gemini 2.5 Pro", context_length: 1048576, supported_parameters: ["tools", "reasoning"] },
];

function orModels(): ModelInfo[] {
  return OR_ENTRIES.map((e) => modelFromOpenRouterEntry(OR_CFG, DEF_BY_KIND.openrouter, e)!);
}

function direct(kind: ProviderKind, id: string, extra: Partial<ModelInfo> = {}): ModelInfo {
  return makeModel({ id: kind, kind, label: kind, enabled: true }, DEF_BY_KIND[kind], id, extra);
}

describe("OpenRouter enrichment", () => {
  const idx = buildOrIndex(orModels());
  const match = (kind: ProviderKind, id: string, extra: Partial<ModelInfo> = {}) => enrichFromOpenRouter(direct(kind, id, extra), kind, idx).orMatch;

  it("normalises slugs", () => {
    expect(normaliseSlug("claude-sonnet-4-5-20250929")).toBe("claude-sonnet-4-5");
    expect(normaliseSlug("gpt-4o-2024-08-06")).toBe("gpt-4o");
    expect(normaliseSlug("models/gemini-2.5-pro")).toBe("gemini-2-5-pro");
    expect(normaliseSlug("accounts/fireworks/models/llama-v3p3-70b-instruct")).toBe("llama-v3p3-70b-instruct");
    expect(normaliseSlug("gpt-oss:120b")).toBe("gpt-oss-120b");
    expect(normaliseSlug("mistral-large-latest")).toBe("mistral-large");
  });

  it("vendor prefix map + date-suffix stripping", () => {
    expect(match("anthropic", "claude-sonnet-4-5-20250929")).toBe("anthropic/claude-sonnet-4.5");
    expect(match("openai", "gpt-4o-2024-08-06")).toBe("openai/gpt-4o");
    expect(match("xai", "grok-4-0709")).toBe("x-ai/grok-4");
    expect(match("google", "gemini-2.5-pro")).toBe("google/gemini-2.5-pro");
    expect(match("mistral", "mistral-large-2411")).toBe("mistralai/mistral-large");
  });

  it("open-weight hosts: direct id, hugging_face_id and unique-name matches", () => {
    expect(match("groq", "openai/gpt-oss-120b")).toBe("openai/gpt-oss-120b");
    expect(match("together", "meta-llama/Llama-3.3-70B-Instruct-Turbo")).toBe("meta-llama/llama-3.3-70b-instruct");
    expect(match("ollama", "gpt-oss:120b")).toBe("openai/gpt-oss-120b");
    expect(match("openai-compatible", "my-own-model")).toBeUndefined();
  });

  it("copies caps with params intersected with the provider's support; never copies prices to local models", () => {
    const g = enrichFromOpenRouter(direct("groq", "openai/gpt-oss-120b"), "groq", idx);
    expect(g.caps.source).toBe("openrouter-match");
    expect(g.caps.tools).toBe(true);
    expect(g.caps.params).toEqual(expect.arrayContaining(["temperature", "reasoning", "maxTokens", "tools"]));
    expect(g.caps.params).not.toContain("topK"); // Groq doesn't take top_k
    expect(g.price).toEqual({ input: 0.1, output: 0.5 });
    expect(g.family).toBe("openai/gpt-oss-120b");
    const o = enrichFromOpenRouter(direct("ollama", "gpt-oss:120b"), "ollama", idx);
    expect(o.price).toBeUndefined();
    expect(o.family).toBe("openai/gpt-oss-120b");
    const unknown = enrichFromOpenRouter(direct("openai-compatible", "my-own-model"), "openai-compatible", idx);
    expect(unknown.family).toBe("openai-compatible/my-own-model");
    expect(unknown.caps.source).toBe("default");
  });
});

/* ───────────── init, settings reactivity, key status */

function routes(extra: (req: NetRequest) => FakeReply | null = () => null) {
  return (req: NetRequest): FakeReply => {
    const e = extra(req);
    if (e) return e;
    const u = new URL(req.url);
    if (u.host === "openrouter.ai" && u.pathname === "/api/v1/models") return json(200, { data: OR_ENTRIES });
    if (u.host === "openrouter.ai" && u.pathname === "/api/v1/key") return json(200, { data: { label: "k", limit: null, usage: 1.5, is_free_tier: false } });
    if (u.host === "openrouter.ai" && u.pathname === "/api/v1/credits") return json(200, { data: { total_credits: 10, total_usage: 2.5 } });
    if (u.host === "openrouter.ai" && u.pathname === "/api/v1/providers") return json(200, { data: [{ name: "B", slug: "b" }, { name: "A", slug: "a" }] });
    if (u.host !== "openrouter.ai" && u.pathname.endsWith("/models")) return json(200, { data: [{ id: "openai/gpt-oss-120b" }, { id: "llama-3.3-70b-versatile" }] });
    return json(404, { error: { message: "not found" } });
  };
}

describe("providers.init and settings reactivity", () => {
  beforeEach(() => resetProviders());
  afterEach(() => {
    resetProviders();
    setNetBackend(tauriBackend);
    setSecretBackend(tauriSecrets);
  });

  it("providerHasKey is null until secret_status answers, then true/false; local providers are always keyed", async () => {
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    setSecretBackend(fakeSecrets({ openrouter: "sk-or-1234" }, { gate }));
    const net = fakeNet(routes());
    setNetBackend(net.backend);
    const fd = fakeDeps({
      providers: [OR_CFG, { id: "groq", kind: "groq", label: "Groq", enabled: true }, { id: "ollama", kind: "ollama", label: "Ollama", enabled: true }],
    });
    const done = providers.init(fd.deps);
    await Promise.resolve();
    expect(providers.providerHasKey("openrouter")).toBeNull();
    expect(providers.providerHasKey("ollama")).toBe(true);
    expect(catalogStore.get().ready).toBe(false);
    open();
    await done;
    expect(providers.providerHasKey("openrouter")).toBe(true);
    expect(providers.providerHasKey("groq")).toBe(false);
    expect(catalogStore.get().ready).toBe(true);
    await whenIdle();
    // models of providers without keys are not listed (but resolvable for caps)
    const s = catalogStore.get();
    expect(s.models.some((m) => m.providerId === "groq")).toBe(false);
    expect(s.byRef["groq:openai/gpt-oss-120b"]).toBeDefined();
    expect(s.models.some((m) => m.ref === "openrouter:anthropic/claude-sonnet-4.5")).toBe(true);
    expect(s.accounts.openrouter?.balanceUsd).toBe(7.5);
    expect(s.orProviders.map((p) => p.name)).toEqual(["A", "B"]);
  });

  it("a settings change reloads exactly the changed provider", async () => {
    setSecretBackend(fakeSecrets({ openrouter: "k1", groq: "k2", together: "k3" }));
    const net = fakeNet(routes());
    setNetBackend(net.backend);
    const fd = fakeDeps({
      providers: [OR_CFG, { id: "groq", kind: "groq", label: "Groq", enabled: true }, { id: "together", kind: "together", label: "Together", enabled: true }],
    });
    await providers.init(fd.deps);
    await whenIdle();
    const modelCalls = () =>
      net.requests
        .filter((r) => {
          const u = new URL(r.url);
          return u.host === "openrouter.ai" ? u.pathname === "/api/v1/models" : u.pathname.endsWith("/models");
        })
        .map((r) => new URL(r.url).host);
    expect(modelCalls().sort()).toEqual(["api.groq.com", "api.together.xyz", "openrouter.ai"]);

    net.requests.length = 0;
    fd.update((s) => ({ ...s, providers: s.providers.map((p) => (p.id === "groq" ? { ...p, baseUrl: "https://groq.example.com/openai/v1" } : p)) }));
    await whenIdle();
    expect(modelCalls()).toEqual(["groq.example.com"]);

    net.requests.length = 0;
    fd.update((s) => ({ ...s, providers: s.providers.map((p) => (p.id === "together" ? { ...p, hiddenModels: ["llama-3.3-70b-versatile"], keyHint: "…zzzz" } : p)) }));
    await whenIdle();
    await Promise.resolve();
    expect(modelCalls()).toEqual([]);
    expect(catalogStore.get().models.some((m) => m.ref === "together:llama-3.3-70b-versatile")).toBe(false);

    net.requests.length = 0;
    fd.update((s) => ({ ...s, providers: s.providers.filter((p) => p.id !== "together") }));
    await whenIdle();
    await Promise.resolve();
    expect(modelCalls()).toEqual([]);
    expect(catalogStore.get().status.together).toBeUndefined();
  });

  it("stale-while-revalidate: cached catalogs show instantly; fresh caches are not refetched", async () => {
    setSecretBackend(fakeSecrets({ openrouter: "k1" }));
    const net = fakeNet(routes());
    setNetBackend(net.backend);
    const fd = fakeDeps();
    await providers.init(fd.deps);
    await whenIdle();
    const cached = fd.kv.get("catalog:openrouter") as { models: unknown[] };
    expect(cached.models.length).toBe(OR_ENTRIES.length);

    resetProviders();
    net.requests.length = 0;
    await providers.init(fd.deps);
    expect(catalogStore.get().models.length).toBe(OR_ENTRIES.length);
    await whenIdle();
    expect(net.requests.filter((r) => r.url.endsWith("/models"))).toEqual([]);
  });

  it("detects local servers at init and adds them (enabled, keyless)", async () => {
    setSecretBackend(fakeSecrets({}));
    const net = fakeNet(
      routes((req) => (req.url.startsWith("http://127.0.0.1:11434/api/tags") ? json(200, { models: [{ name: "qwen3:8b", digest: "d1", details: { family: "qwen3", parameter_size: "8B" } }] }) : req.url.includes("/api/show") ? json(200, { capabilities: ["completion", "tools", "thinking"], model_info: { "qwen3.context_length": 40960 } }) : req.url.includes("/api/ps") ? json(200, { models: [] }) : null)),
      (url) => url.startsWith("http://127.0.0.1:11434"),
    );
    setNetBackend(net.backend);
    const fd = fakeDeps();
    await providers.init(fd.deps);
    await whenIdle();
    await Promise.resolve();
    await whenIdle();
    expect(fd.settings().providers.map((p) => p.id)).toEqual(["openrouter", "ollama"]);
    const m = catalogStore.get().byRef["ollama:qwen3:8b"];
    expect(m?.local).toBe(true);
    expect(m?.caps.tools).toBe(true);
    expect(m?.caps.contextLength).toBe(40960);
    expect(catalogStore.get().status.ollama.online).toBe(true);
  });

  it("migrates the v0.3 key into Credential Manager and clears the legacy copy", async () => {
    const secrets = fakeSecrets({});
    setSecretBackend(secrets);
    setNetBackend(fakeNet(routes()).backend);
    const fd = fakeDeps({}, "sk-or-legacy-9999");
    await providers.init(fd.deps);
    expect(secrets.store.get("openrouter")).toEqual({ key: "sk-or-legacy-9999", origin: "https://openrouter.ai" });
    expect(fd.legacy.key).toBe("");
    expect(providers.providerHasKey("openrouter")).toBe(true);
    expect(fd.settings().providers[0].keyHint).toBe("…9999");
  });

  it("keeps the legacy key as a fallback when Credential Manager fails", async () => {
    setSecretBackend(fakeSecrets({}, { failSet: true }));
    const net = fakeNet(routes());
    setNetBackend(net.backend);
    const fd = fakeDeps({}, "sk-or-legacy-9999");
    await providers.init(fd.deps);
    expect(fd.legacy.key).toBe("sk-or-legacy-9999");
    expect(providers.providerHasKey("openrouter")).toBe(true);
    await whenIdle();
    const keyReq = net.requests.find((r) => r.url.endsWith("/key"));
    expect(keyReq?.auth).toBeNull();
    expect(keyReq?.headers).toContainEqual(["Authorization", "Bearer sk-or-legacy-9999"]);
  });

  it("setKey validates via account() and removes rejected keys", async () => {
    const secrets = fakeSecrets({});
    setSecretBackend(secrets);
    let reject = true;
    setNetBackend(fakeNet(routes((req) => (req.url.endsWith("/key") && reject ? json(401, { error: { message: "No auth credentials found", code: 401 } }) : null))).backend);
    const fd = fakeDeps();
    await providers.init(fd.deps);
    const bad = await providers.setKey("openrouter", "sk-bad");
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/rejected the key/);
    expect(secrets.store.has("openrouter")).toBe(false);
    reject = false;
    const good = await providers.setKey("openrouter", "sk-good-abcd");
    expect(good.ok).toBe(true);
    expect(good.account?.usageUsd).toBe(1.5);
    expect(providers.keyBackend("openrouter")).toBe("credential-manager");
    await whenIdle();
  });

  it("network failures to cloud providers report offline, the next success online", async () => {
    setSecretBackend(fakeSecrets({ openrouter: "k" }));
    let down = true;
    setNetBackend(fakeNet((req) => (down ? { throws: "error sending request: connection refused" } : routes()(req))).backend);
    const fd = fakeDeps();
    await providers.init(fd.deps);
    await whenIdle();
    expect(fd.online[0]).toBe(false);
    expect(catalogStore.get().status.openrouter.error).toMatch(/connection refused/);
    down = false;
    await providers.reloadCatalog("openrouter");
    expect(fd.online[fd.online.length - 1]).toBe(true);
    expect(catalogStore.get().status.openrouter.error).toBeUndefined();
  });
});

describe("curated onboarding models", () => {
  afterEach(() => resetProviders());

  it("resolves preference lists across routes, cheapest-capable fallbacks, free and local", async () => {
    const { resolveCurated } = await import("../curated");
    const { setDeps } = await import("../runtime");
    setDeps(fakeDeps({ providers: [OR_CFG, { id: "anthropic", kind: "anthropic", label: "Anthropic", enabled: true }, { id: "ollama", kind: "ollama", label: "Ollama", enabled: true }] }).deps);
    const idx = buildOrIndex(orModels());
    const or = orModels().map((m) => enrichFromOpenRouter(m, "openrouter", idx));
    const claudeDirect = enrichFromOpenRouter(direct("anthropic", "claude-sonnet-4-5-20250929"), "anthropic", idx);
    const local = direct("ollama", "qwen3:8b", { loaded: true });
    const cards = resolveCurated([...or, claudeDirect, local]);
    const by = Object.fromEntries(cards.map((c) => [c.id, c.ref]));
    // preference lists; preferDirect picks the direct Anthropic route for Claude
    expect(by.smartest).toBe("openrouter:google/gemini-2.5-pro"); // third preference; only routed via OpenRouter
    expect(by.coding).toBe("anthropic:claude-sonnet-4-5-20250929");
    expect(by.fast).toBe("openrouter:openai/gpt-oss-120b");
    expect(by.free).toBe("openrouter:openai/gpt-oss-120b:free");
    expect(by.vision).toBe("anthropic:claude-sonnet-4-5-20250929");
    expect(by.local).toBe("ollama:qwen3:8b");
    expect(cards.map((c) => c.title)).toEqual(["Fast & cheap", "Smartest", "Best for coding/agents", "Vision", "Free", "Local"]);
  });
});
