import { describe, expect, it } from "vitest";
import type { Endpoint, ModelInfo } from "../../core/types";
import { defaultCaps } from "../../providers/models";
import { GROUPS, PARAMS, PARAM_BY_KEY } from "../schema";
import { ParamError, coerceValue, countActive, defaultParamState, normalizeParamState, parseExtraBody } from "../state";
import { supportFor } from "../support";

describe("schema", () => {
  it("every spec has a group, tier and unique key; canonical or scoped passthrough", () => {
    const keys = new Set<string>();
    for (const p of PARAMS) {
      expect(keys.has(p.key)).toBe(false);
      keys.add(p.key);
      expect(GROUPS).toContain(p.group);
      expect(["basic", "advanced"]).toContain(p.tier);
    }
    expect(PARAM_BY_KEY["plugin.web"]).toBeUndefined();
    expect(PARAM_BY_KEY["provider.sort"].scope).toEqual(["openrouter"]);
    expect(PARAM_BY_KEY.temperature.canonical).toBe("temperature");
    expect(PARAMS.filter((p) => p.tier === "basic").map((p) => p.key)).toEqual(
      expect.arrayContaining(["temperature", "max_tokens", "reasoning.effort", "response_format"]),
    );
  });
});

describe("param state", () => {
  it("defaults: stream and usage.include on; countActive ignores them", () => {
    const s = defaultParamState();
    expect(s.enabled.stream).toBe(true);
    expect(s.enabled["usage.include"]).toBe(true);
    expect(countActive(s)).toBe(0);
    s.enabled.temperature = true;
    expect(countActive(s)).toBe(1);
  });

  it("normalises v0.3 states: fills new keys, converts list text, drops plugin.web", () => {
    const n = normalizeParamState({ enabled: { "plugin.web": true, stop: true }, values: { stop: "END\nSTOP", "provider.order": "a, b", "plugin.web": true }, extraBody: "{}" });
    expect(n.values.stop).toEqual(["END", "STOP"]);
    expect(n.values["provider.order"]).toEqual(["a", "b"]);
    expect(n.enabled["plugin.web"]).toBeUndefined();
    expect(n.values["plugin.web"]).toBeUndefined();
    expect(n.values.temperature).toBe(1);
    expect(n.extraBody).toBe("{}");
    expect(normalizeParamState({ enabled: {}, values: {}, extraBody: "" }).enabled.stream).toBe(true);
  });

  it("coerces values per kind", () => {
    expect(coerceValue(PARAM_BY_KEY.temperature, "0.5")).toBe(0.5);
    expect(coerceValue(PARAM_BY_KEY.seed, "41.6")).toBe(41);
    expect(coerceValue(PARAM_BY_KEY.stop, "a\\nb\nc")).toEqual(["a\nb", "c"]);
    expect(coerceValue(PARAM_BY_KEY.tool_choice, '{"type":"function","function":{"name":"f"}}')).toEqual({ type: "function", function: { name: "f" } });
    expect(coerceValue(PARAM_BY_KEY.tool_choice, "auto")).toBe("auto");
    expect(() => coerceValue(PARAM_BY_KEY.temperature, "abc")).toThrow(ParamError);
    expect(() => coerceValue(PARAM_BY_KEY.response_format, "{")).toThrow(/invalid JSON/);
  });

  it("parses the extra body", () => {
    expect(parseExtraBody("")).toEqual({});
    expect(parseExtraBody("{\n  \n}")).toEqual({});
    expect(parseExtraBody('{"a":1}')).toEqual({ a: 1 });
    expect(() => parseExtraBody("[1]")).toThrow(/JSON object/);
  });
});

describe("supportFor", () => {
  const ep = (name: string, sp: string[]): Endpoint => ({ name, provider_name: name, tag: name.toLowerCase(), supported_parameters: sp });
  const orModel: ModelInfo = { id: "x/y", name: "y", ref: "openrouter:x/y", providerId: "openrouter", supported_parameters: ["temperature", "tools"], caps: { ...defaultCaps(), params: ["temperature", "tools", "maxTokens"], source: "provider" } };

  it("OpenRouter endpoints decide first (yes / partial / no with counts)", () => {
    const eps = [ep("A", ["temperature", "top_k"]), ep("B", ["temperature"])];
    expect(supportFor(PARAM_BY_KEY.temperature, orModel, eps, "openrouter")).toEqual({ level: "yes", supported: 2, total: 2 });
    expect(supportFor(PARAM_BY_KEY.top_k, orModel, eps, "openrouter")).toEqual({ level: "partial", supported: 1, total: 2 });
    expect(supportFor(PARAM_BY_KEY.seed, orModel, eps, "openrouter")).toEqual({ level: "no", supported: 0, total: 2 });
  });

  it("then model caps, then provider support, then unknown", () => {
    expect(supportFor(PARAM_BY_KEY.top_k, orModel, null, "openrouter").level).toBe("no");
    expect(supportFor(PARAM_BY_KEY.temperature, orModel, null, "openrouter").level).toBe("yes");
    expect(supportFor(PARAM_BY_KEY.top_k, undefined, null, "groq").level).toBe("no");
    expect(supportFor(PARAM_BY_KEY.temperature, undefined, null, "groq").level).toBe("unknown");
    expect(supportFor(PARAM_BY_KEY["provider.sort"], undefined, null, "groq").level).toBe("no");
    expect(supportFor(PARAM_BY_KEY["provider.sort"], orModel, null, "openrouter").level).toBe("yes");
    expect(supportFor(PARAM_BY_KEY["groq.reasoning_format"], undefined, null, "groq").level).toBe("yes");
  });

  it("output-modality gated specs", () => {
    expect(supportFor(PARAM_BY_KEY.modalities, orModel, null, "openrouter").level).toBe("no");
    const img = { ...orModel, architecture: { output_modalities: ["text", "image"] } };
    expect(supportFor(PARAM_BY_KEY.modalities, img, null, "openrouter").level).toBe("yes");
  });
});
