import { describe, expect, it } from "vitest";
import type { Assistant } from "../../core/types";
import { ASSISTANTS_FORMAT, exportAssistants, exportPrompts, normalizeModelRef, parseAssistantsImport, parsePromptsImport, stripSecretsFromExtraBody } from "../io";

let n = 0;
const opts = () => ({ now: 1000, newId: () => `new-${++n}` });

const sample: Assistant = {
  id: "a1",
  name: "Release notes",
  emoji: "📝",
  color: "#6366f1",
  description: "Writes release notes",
  model: "openai:gpt-4o",
  instructions: "Write release notes.",
  params: { enabled: { temperature: true }, values: { temperature: 0.3 }, extraBody: '{\n  "provider": { "order": ["x"] },\n  "api_key": "sk-secret"\n}' },
  tools: { web: true, connectors: ["github"] },
  agentMode: "ask",
  starters: ["Draft notes for v2"],
  createdAt: 1,
  updatedAt: 2,
};

describe("assistant export", () => {
  it("round-trips and never contains ids, built-in flags or keys", () => {
    const json = exportAssistants([{ ...sample, builtIn: true }], 0);
    const parsed = JSON.parse(json) as { format: string; version: number; assistants: Record<string, unknown>[] };
    expect(parsed.format).toBe(ASSISTANTS_FORMAT);
    expect(parsed.version).toBe(1);
    const out = parsed.assistants[0];
    expect(out.id).toBeUndefined();
    expect(out.builtIn).toBeUndefined();
    expect(out.createdAt).toBeUndefined();
    expect(json).not.toContain("sk-secret");
    expect(json).not.toContain("api_key");

    const back = parseAssistantsImport(json, opts());
    expect(back.errors).toEqual([]);
    expect(back.items).toHaveLength(1);
    const a = back.items[0];
    expect(a.id).toMatch(/^new-/);
    expect(a.builtIn).toBeUndefined();
    expect(a.createdAt).toBe(1000);
    expect(a.name).toBe("Release notes");
    expect(a.model).toBe("openai:gpt-4o");
    expect(a.tools).toEqual({ web: true, connectors: ["github"] });
    expect(a.agentMode).toBe("ask");
    expect(a.params?.enabled.temperature).toBe(true);
    expect(a.params?.values.temperature).toBe(0.3);
    expect(a.params?.extraBody).toContain("provider");
    expect(a.params?.extraBody).not.toContain("sk-secret");
  });
});

describe("assistant import validation", () => {
  it("strips unknown fields", () => {
    const r = parseAssistantsImport({ assistants: [{ name: "X", evil: "<script>", id: "keep-me", builtIn: true, createdAt: 5, tools: { web: false, hack: 1 } }] }, opts());
    expect(r.errors).toEqual([]);
    const a = r.items[0] as unknown as Record<string, unknown>;
    expect(a.evil).toBeUndefined();
    expect(a.id).not.toBe("keep-me");
    expect(a.builtIn).toBeUndefined();
    expect(a.createdAt).toBe(1000);
    expect(a.tools).toEqual({ web: false });
    expect(Object.keys(a).sort()).toEqual(["createdAt", "description", "emoji", "id", "instructions", "name", "starters", "tools", "updatedAt"]);
    expect(r.items[0].emoji).toBe("🤖");
  });

  it("rejects malformed items with a reason and keeps the valid ones", () => {
    const r = parseAssistantsImport(
      [
        { name: "Good" },
        "just a string",
        { description: "no name" },
        { name: "   " },
        { name: 42 },
        { name: "Bad mode", agentMode: "yolo" },
        { name: "Bad starters", starters: ["ok", 3] },
        { name: "Bad params", params: { enabled: { temperature: "yes" } } },
        { name: "Bad tools", tools: { connectors: 5 } },
        { name: "Bad model", model: 12 },
        null,
      ],
      opts(),
    );
    expect(r.items.map((a) => a.name)).toEqual(["Good"]);
    expect(r.errors).toHaveLength(10);
    expect(r.errors[0]).toMatch(/^Item 2: not an object/);
    expect(r.errors[1]).toMatch(/"name" is missing/);
    expect(r.errors[2]).toMatch(/"name" is empty/);
    expect(r.errors[3]).toMatch(/"name" must be text/);
    expect(r.errors[4]).toMatch(/Bad mode.*agentMode/);
    expect(r.errors[5]).toMatch(/starters/);
    expect(r.errors[6]).toMatch(/params\.enabled\.temperature/);
    expect(r.errors[7]).toMatch(/tools\.connectors/);
    expect(r.errors[8]).toMatch(/"model" must be text/);
  });

  it("rejects files that aren't assistant files", () => {
    expect(parseAssistantsImport("{not json", opts())).toEqual({ items: [], errors: ["The file is not valid JSON."] });
    expect(parseAssistantsImport('{"format":"routerchat-prompts","prompts":[]}', opts()).errors[0]).toMatch(/not a RouterChat assistants file/);
    expect(parseAssistantsImport("42", opts()).errors[0]).toMatch(/not a RouterChat assistants file/);
    expect(parseAssistantsImport({ hello: 1 }, opts()).errors[0]).toMatch(/not a RouterChat assistants file/);
  });

  it("accepts v0.3 presets (bare model ids, systemPrompt) and a single object", () => {
    const r = parseAssistantsImport({ app: "RouterChat", version: 1, settings: { presets: [{ id: "p", name: "Old", model: "anthropic/claude-3.5-sonnet", systemPrompt: "Be brief." }] } }, opts());
    expect(r.errors).toEqual([]);
    expect(r.items[0].model).toBe("openrouter:anthropic/claude-3.5-sonnet");
    expect(r.items[0].instructions).toBe("Be brief.");
    expect(parseAssistantsImport({ name: "Solo" }, opts()).items).toHaveLength(1);
  });

  it("limits sizes", () => {
    const r = parseAssistantsImport([{ name: "x".repeat(500), starters: Array.from({ length: 20 }, (_, i) => `s${i}`), emoji: "🤖🤖🤖🤖🤖🤖🤖🤖🤖🤖" }], opts());
    expect(r.items[0].name).toHaveLength(120);
    expect(r.items[0].starters).toHaveLength(8);
    expect([...r.items[0].emoji]).toHaveLength(8);
  });
});

describe("helpers", () => {
  it("normalizeModelRef keeps refs and prefixes bare ids", () => {
    expect(normalizeModelRef("openai:gpt-4o")).toBe("openai:gpt-4o");
    expect(normalizeModelRef("openai/gpt-4o")).toBe("openrouter:openai/gpt-4o");
    expect(normalizeModelRef("meta-llama/llama-3:free")).toBe("openrouter:meta-llama/llama-3:free");
    expect(normalizeModelRef("ollama:llama3:8b")).toBe("ollama:llama3:8b");
  });

  it("stripSecretsFromExtraBody removes credential-looking keys at any depth", () => {
    const s = stripSecretsFromExtraBody(JSON.stringify({ a: 1, headers: { Authorization: "Bearer x", ok: true }, nested: [{ token: "t" }] }));
    expect(JSON.parse(s)).toEqual({ a: 1, headers: { ok: true }, nested: [{}] });
    expect(stripSecretsFromExtraBody('{\n  \n}')).toBe('{\n  \n}');
    expect(stripSecretsFromExtraBody('{"apiKey": "x"')).toBe("");
  });
});

describe("prompt import/export", () => {
  it("round-trips, normalises shortcuts and tags, drops unusable shortcuts", () => {
    const json = exportPrompts([{ id: "p", name: "Commit", body: "Write {{x}}", tags: ["git"], shortcut: "commit", useCount: 4, createdAt: 1, updatedAt: 1 }], 0);
    expect(json).not.toContain("useCount");
    const r = parsePromptsImport(json, opts());
    expect(r.errors).toEqual([]);
    expect(r.items[0]).toMatchObject({ name: "Commit", body: "Write {{x}}", tags: ["git"], shortcut: "commit" });

    const r2 = parsePromptsImport({ prompts: [{ name: "A", body: "b", tags: ["#Dev", "dev", " x "], shortcut: "/Fix" }, { name: "B", body: "c", shortcut: "has space" }, { name: "C" }, { name: "D", body: "d", tags: "x" }] }, opts());
    expect(r2.items.map((p) => p.name)).toEqual(["A", "B"]);
    expect(r2.items[0].tags).toEqual(["Dev", "x"]);
    expect(r2.items[0].shortcut).toBe("fix");
    expect(r2.items[1].shortcut).toBeUndefined();
    expect(r2.errors).toHaveLength(2);
    expect(r2.errors[0]).toMatch(/"body" is missing/);
    expect(r2.errors[1]).toMatch(/"tags"/);
  });
});
