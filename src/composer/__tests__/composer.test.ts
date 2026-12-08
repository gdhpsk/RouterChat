import { describe, expect, it } from "vitest";
import type { ChatTools, McpServerConfig, ModelCaps, ModelInfo, ParamState, PromptTemplate, ProviderConfig, ReasoningCaps } from "../../core/types";
import { applyMention, applySlash, detectTrigger, insertAt, mentionedPaths } from "../logic/trigger";
import { buildSlashItems, filterSlashItems, slashNameOf, type SlashCommandLike } from "../logic/slash";
import { fillReducer, finishFill, startFill } from "../logic/promptFill";
import {
  PERMISSION_CYCLE, canCyclePermission, harnessActive, needsFullAccessConfirm, nextPermission, permissionTone, resolveConnectors, showPermissionChip, toggleConnector,
} from "../logic/permission";
import { decideSend, sendKeyOf, type SendState } from "../logic/send";
import { fitHint, fitTags, modelFit, suggestFit } from "../logic/modelFit";
import { readThink, thinkChipLabel, thinkOptions, writeThink } from "../logic/think";
import { isImageMode, readImageOption, writeImageMode, writeImageOption, K_ASPECT } from "../logic/imageMode";
import { multipartBase64, pickTranscriber } from "../logic/voice";
import {
  buildFamilyRows, customRefFromQuery, filterModels, findModelByQuery, parseScopedQuery, popoverSections, preferredRoute, providerCounts, rankModels, sortRows, EMPTY_FILTER,
} from "../models/rank";

/* ───────────── fixtures */

function caps(p: Partial<ModelCaps> = {}): ModelCaps {
  return {
    input: ["text"], output: ["text"], tools: true, toolChoice: true, parallelTools: true, reasoning: null, structured: null, webSearch: null,
    promptCaching: null, params: null, source: "provider", ...p,
  };
}

function model(ref: string, p: Partial<ModelInfo> = {}, c: Partial<ModelCaps> = {}): ModelInfo {
  const i = ref.indexOf(":");
  const providerId = ref.slice(0, i);
  const id = ref.slice(i + 1);
  return { id, name: p.name ?? id, ref, providerId, caps: caps(c), ...p };
}

const params = (p: Partial<ParamState> = {}): ParamState => ({ enabled: {}, values: {}, extraBody: "", ...p });

/* ───────────── @mention / slash triggers */

describe("trigger detection and replacement", () => {
  it("detects @mentions at the start and after whitespace only", () => {
    expect(detectTrigger("@src", 4)).toEqual({ kind: "mention", query: "src", start: 0, end: 4 });
    expect(detectTrigger("look at @src/ma", 15)).toEqual({ kind: "mention", query: "src/ma", start: 8, end: 15 });
    expect(detectTrigger("mail me@example", 15)).toBeNull();
    expect(detectTrigger("@", 1)).toEqual({ kind: "mention", query: "", start: 0, end: 1 });
  });

  it("extends the token past the caret and respects disabled kinds", () => {
    expect(detectTrigger("see @src/app.ts now", 7)).toEqual({ kind: "mention", query: "sr", start: 4, end: 15 });
    expect(detectTrigger("@src", 4, { mention: false })).toBeNull();
    expect(detectTrigger("/comp", 5, { slash: false })).toBeNull();
  });

  it("detects slash only as the first word of the composer", () => {
    expect(detectTrigger("/comp", 5)).toEqual({ kind: "slash", query: "comp", start: 0, end: 5 });
    expect(detectTrigger("/", 1)).toEqual({ kind: "slash", query: "", start: 0, end: 1 });
    expect(detectTrigger("hi /comp", 8)).toBeNull();
    expect(detectTrigger("/compact now", 12)).toBeNull();
  });

  it("replaces a mention with the path and a trailing space (none for folders)", () => {
    const t = detectTrigger("open @sr please", 8)!;
    expect(applyMention("open @sr please", t, "src/app.ts")).toEqual({ text: "open @src/app.ts please", caret: 17 });
    const t2 = detectTrigger("@sr", 3)!;
    expect(applyMention("@sr", t2, "src/")).toEqual({ text: "@src/", caret: 5 });
    expect(applyMention("@sr", t2, "src/a.ts")).toEqual({ text: "@src/a.ts ", caret: 10 });
  });

  it("completes a slash command for arguments", () => {
    const t = detectTrigger("/com", 4)!;
    expect(applySlash("/com", t, "compact")).toEqual({ text: "/compact ", caret: 9 });
  });

  it("inserts snippets with padding", () => {
    expect(insertAt("hello", 5, 5, "world")).toEqual({ text: "hello world", caret: 11 });
    expect(insertAt("", 0, 0, "x")).toEqual({ text: "x", caret: 1 });
    expect(insertAt("a b", 1, 2, "!")).toEqual({ text: "a !b", caret: 3 });
  });

  it("lists mentioned files", () => {
    expect(mentionedPaths("fix @src/a.ts and @src/ and @src/a.ts @b.md")).toEqual(["src/a.ts", "b.md"]);
  });
});

/* ───────────── slash menu */

const tpl = (id: string, name: string, shortcut?: string, lastUsedAt?: number): PromptTemplate => ({
  id, name, body: `Body of ${name}`, tags: [], createdAt: 0, updatedAt: 0, ...(shortcut ? { shortcut } : {}), ...(lastUsedAt ? { lastUsedAt } : {}),
});

describe("slash menu", () => {
  const commands: SlashCommandLike[] = [
    { id: "chat.compact", title: "Compact", slash: { name: "compact", hint: "Summarise", args: "[focus]" } },
    { id: "engine.init", title: "Init", slash: { name: "init", hint: "Create AGENTS.md", modes: ["workspace"] } },
    { id: "model.switch", title: "Switch model", slash: { name: "model", hint: "Switch model", args: "[name]" } },
    { id: "prompt.insert.p1", title: "Commit message", slash: { name: "commit", hint: "Prompt" } },
    { id: "app.palette", title: "Palette" },
  ];
  const prompts = [tpl("p1", "Commit message", "commit"), tpl("p2", "Translate", undefined, 5), tpl("p3", "Model card", "model"), tpl("p4", "Explain", "")];

  it("filters by mode and lists templates without a slash command once", () => {
    const chat = buildSlashItems(commands, prompts, "chat");
    expect(chat.filter((i) => i.kind === "command").map((i) => i.name)).toEqual(["commit", "compact", "model"]);
    const promptIds = chat.filter((i) => i.kind === "prompt").map((i) => i.id);
    // p1 is already /commit; p3's shortcut collides with /model so it is listed by name; no duplicates.
    // Order: most recently used first, then by name.
    expect(promptIds).toEqual(["p2", "p4", "p3"]);
    expect(new Set(chat.map((i) => `${i.kind}:${i.id}`)).size).toBe(chat.length);
    const ws = buildSlashItems(commands, prompts, "workspace");
    expect(ws.some((i) => i.name === "init")).toBe(true);
  });

  it("filters by prefix first, then fuzzy, keeping Commands before Prompts", () => {
    const items = buildSlashItems(commands, prompts, "chat");
    const r = filterSlashItems(items, "co");
    expect(r[0].name).toBe("commit");
    expect(r[1].name).toBe("compact");
    expect(filterSlashItems(items, "tra").map((i) => i.id)).toEqual(["p2"]);
    expect(filterSlashItems(items, "").length).toBe(items.length);
    expect(filterSlashItems(items, "zzzz")).toEqual([]);
  });

  it("parses slash names", () => {
    expect(slashNameOf("/compact focus")).toBe("compact");
    expect(slashNameOf("  /Model gpt")).toBe("model");
    expect(slashNameOf("hello /x")).toBeNull();
    expect(slashNameOf("/")).toBeNull();
  });
});

/* ───────────── prompt fill */

describe("prompt fill state machine", () => {
  it("inserts directly when there is nothing to fill", () => {
    expect(startFill("Today is {{date}}", { date: "2026-12-06" })).toEqual({ kind: "done", text: "Today is 2026-12-06" });
    expect(startFill("Plain text")).toEqual({ kind: "done", text: "Plain text" });
  });

  it("resolves built-ins at open and walks the fields with Tab / Shift+Tab", () => {
    const r = startFill("Translate {{text}} to {{lang|French|German}} ({{tone:formal}}) {{clipboard}} {{selection}}", { clipboard: "CB", selection: "SEL" }, "t1");
    expect(r.kind).toBe("form");
    if (r.kind !== "form") return;
    let s = r.state;
    expect(s.fields.map((f) => f.name)).toEqual(["text", "lang", "tone"]);
    expect(s.fields.map((f) => f.value)).toEqual(["", "French", "formal"]);
    expect(s.index).toBe(0);
    s = fillReducer(s, { type: "set", index: 0, value: "hello" });
    s = fillReducer(s, { type: "next" });
    expect(s.index).toBe(1);
    s = fillReducer(s, { type: "set", index: 1, value: "German" });
    s = fillReducer(s, { type: "next" });
    s = fillReducer(s, { type: "next" });
    expect(s.index).toBe(0); // wraps
    s = fillReducer(s, { type: "prev" });
    expect(s.index).toBe(2); // wraps backwards
    s = fillReducer(s, { type: "focus", index: 1 });
    expect(s.index).toBe(1);
    expect(fillReducer(s, { type: "focus", index: 9 })).toBe(s);
    expect(finishFill(s)).toBe("Translate hello to German (formal) CB SEL");
  });

  it("keeps state identity when nothing changes", () => {
    const r = startFill("{{a}}");
    if (r.kind !== "form") throw new Error("expected form");
    expect(fillReducer(r.state, { type: "set", index: 0, value: "" })).toBe(r.state);
  });
});

/* ───────────── permission */

const servers: McpServerConfig[] = [
  { id: "gh", name: "github", enabled: true, transport: "stdio", approval: "ask" },
  { id: "pg", name: "postgres", enabled: true, transport: "stdio", approval: "ask" },
  { id: "off", name: "disabled", enabled: false, transport: "stdio", approval: "ask" },
];
const tools = (t: Partial<ChatTools> = {}): ChatTools => ({ web: false, connectors: [], computer: false, ...t });

describe("permission chip", () => {
  it("cycles Plan → Read only → Ask → Auto-edit → Plan and never reaches Full access", () => {
    expect(PERMISSION_CYCLE).toEqual(["plan", "read-only", "ask", "auto-edit"]);
    expect(nextPermission("plan")).toBe("read-only");
    expect(nextPermission("read-only")).toBe("ask");
    expect(nextPermission("ask")).toBe("auto-edit");
    expect(nextPermission("auto-edit")).toBe("plan");
    expect(nextPermission("full")).toBe("plan");
    expect(nextPermission(undefined)).toBe("auto-edit");
    let m = nextPermission("plan");
    for (let i = 0; i < 20; i++) {
      expect(m).not.toBe("full");
      m = nextPermission(m);
    }
  });

  it("cycles only in an empty composer", () => {
    expect(canCyclePermission("", 0)).toBe(true);
    expect(canCyclePermission("x", 0)).toBe(false);
    expect(canCyclePermission(" ", 0)).toBe(false);
    expect(canCyclePermission("", 1)).toBe(false);
  });

  it("resolves connectors to configured and enabled servers", () => {
    expect(resolveConnectors("all", servers)).toEqual(["gh", "pg"]);
    expect(resolveConnectors(["pg", "off", "ghost"], servers)).toEqual(["pg"]);
    expect(resolveConnectors([], servers)).toEqual([]);
    expect(toggleConnector("all", "gh", servers)).toEqual(["pg"]);
    expect(toggleConnector(["pg"], "gh", servers)).toEqual(["pg", "gh"]);
  });

  it("shows the chip in Workspace mode, and in Chat only with an acting tool", () => {
    expect(showPermissionChip({ mode: "workspace", tools: tools() }, servers)).toBe(true);
    expect(showPermissionChip({ mode: "chat", tools: tools({ web: true }) }, servers)).toBe(false);
    expect(showPermissionChip({ mode: "chat", tools: tools({ computer: true }) }, servers)).toBe(true);
    expect(showPermissionChip({ mode: "chat", tools: tools({ connectors: ["off"] }) }, servers)).toBe(false);
    expect(harnessActive({ mode: "chat", tools: tools({ connectors: "all" }) }, servers)).toBe(true);
    expect(harnessActive({ mode: "chat", tools: tools({ connectors: "all" }) }, [])).toBe(false);
  });

  it("colours and Full access confirmation scope", () => {
    expect(permissionTone("full")).toBe("danger");
    expect(permissionTone("auto-edit")).toBe("info");
    expect(permissionTone("plan")).toBe("neutral");
    const ws = { id: "c1", mode: "workspace" as const, workspace: "C:\\Code\\App" };
    expect(needsFullAccessConfirm(ws, [], new Set())).toBe(true);
    expect(needsFullAccessConfirm(ws, [{ path: "c:\\code\\app", name: "App", lastUsedAt: 0, fullAccessConfirmed: true }], new Set())).toBe(false);
    expect(needsFullAccessConfirm(ws, [], new Set(["ws:c:\\code\\app"]))).toBe(false);
    expect(needsFullAccessConfirm({ id: "c2", mode: "chat" }, [], new Set(["c1"]))).toBe(true);
    expect(needsFullAccessConfirm({ id: "c2", mode: "chat" }, [], new Set(["c2"]))).toBe(false);
  });
});

/* ───────────── send keys / whenBusy */

describe("whenBusy choice by key and state", () => {
  const base: SendState = { running: false, approvalPending: false, empty: false, sendOnEnter: true };

  it("idle: Enter and the button send; Shift+Enter is a newline; empty does nothing", () => {
    expect(decideSend("enter", base)).toEqual({ action: "send", whenBusy: "reject" });
    expect(decideSend("button", base)).toEqual({ action: "send", whenBusy: "reject" });
    expect(decideSend("ctrl-enter", base)).toEqual({ action: "send", whenBusy: "reject" });
    expect(decideSend("shift-enter", base)).toEqual({ action: "newline" });
    expect(decideSend("enter", { ...base, empty: true })).toEqual({ action: "none" });
  });

  it("running: Enter queues, Ctrl+Enter interrupts, Queue button queues", () => {
    const run = { ...base, running: true };
    expect(decideSend("enter", run)).toEqual({ action: "send", whenBusy: "queue" });
    expect(decideSend("ctrl-enter", run)).toEqual({ action: "send", whenBusy: "interrupt" });
    expect(decideSend("queue-button", run)).toEqual({ action: "send", whenBusy: "queue" });
  });

  it("approval pending: Enter queues; Ctrl+Enter in an EMPTY composer is approval.allow; with text it never decides", () => {
    const wait = { ...base, running: true, approvalPending: true };
    expect(decideSend("enter", wait)).toEqual({ action: "send", whenBusy: "queue" });
    expect(decideSend("ctrl-enter", { ...wait, empty: true })).toEqual({ action: "passthrough" });
    expect(decideSend("ctrl-enter", wait)).toEqual({ action: "send", whenBusy: "interrupt" });
    expect(decideSend("ctrl-enter", { ...base, empty: true })).toEqual({ action: "none" });
  });

  it("send with Ctrl+Enter setting", () => {
    const s = { ...base, sendOnEnter: false };
    expect(decideSend("enter", s)).toEqual({ action: "newline" });
    expect(decideSend("ctrl-enter", s)).toEqual({ action: "send", whenBusy: "reject" });
    expect(decideSend("ctrl-enter", { ...s, running: true })).toEqual({ action: "send", whenBusy: "queue" });
    expect(decideSend("ctrl-shift-enter", { ...s, running: true })).toEqual({ action: "send", whenBusy: "interrupt" });
  });

  it("blocked (folder missing / no key) never sends", () => {
    expect(decideSend("enter", { ...base, blocked: true })).toEqual({ action: "none" });
    expect(decideSend("button", { ...base, blocked: true })).toEqual({ action: "none" });
  });

  it("maps key events", () => {
    const k = (p: Partial<{ key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean; isComposing: boolean }>) =>
      sendKeyOf({ key: "Enter", ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, ...p });
    expect(k({})).toBe("enter");
    expect(k({ ctrlKey: true })).toBe("ctrl-enter");
    expect(k({ ctrlKey: true, shiftKey: true })).toBe("ctrl-shift-enter");
    expect(k({ shiftKey: true })).toBe("shift-enter");
    expect(k({ isComposing: true })).toBeNull();
    expect(k({ key: "a" })).toBeNull();
  });
});

/* ───────────── model fit */

describe("model fit", () => {
  const noTools = model("openrouter:x/plain", {}, { tools: false });
  const vision = model("openrouter:x/vision", {}, { input: ["text", "image"] });
  const unknown = model("ollama:llama", {}, { tools: false, source: "default" });

  it("warns about tools only when the harness is on and caps are known", () => {
    expect(modelFit(noTools, { tools: true, images: false })).toEqual({ noTools: true, noVision: false });
    expect(modelFit(noTools, { tools: false, images: false })).toEqual({ noTools: false, noVision: false });
    expect(modelFit(unknown, { tools: true, images: true })).toEqual({ noTools: false, noVision: false });
    expect(modelFit(undefined, { tools: true, images: true })).toEqual({ noTools: false, noVision: false });
  });

  it("warns about images on a model without image input", () => {
    expect(modelFit(noTools, { tools: false, images: true })).toEqual({ noTools: false, noVision: true });
    expect(modelFit(vision, { tools: true, images: true })).toEqual({ noTools: false, noVision: false });
    expect(fitTags(noTools, { tools: true, images: true })).toEqual(["no tools", "no vision"]);
  });

  it("suggests a fitting favorite, then recent, then curated", () => {
    const byRef = Object.fromEntries([noTools, vision, unknown].map((m) => [m.ref, m]));
    const needs = { tools: true, images: true };
    expect(suggestFit(byRef, [noTools, vision], { favorites: [noTools.ref, vision.ref], recent: [], needs })?.ref).toBe(vision.ref);
    expect(suggestFit(byRef, [noTools], { favorites: [], recent: [], needs })).toBeUndefined();
    expect(suggestFit(byRef, [noTools, vision], { favorites: [], recent: [], needs, exclude: vision.ref })).toBeUndefined();
    const hint = fitHint({ noTools: true, noVision: false }, vision, (m) => m.name);
    expect(hint).toBe("This model can't use tools · Switch to x/vision");
    expect(fitHint({ noTools: false, noVision: true }, undefined, (m) => m.name)).toBe("This model can't see images");
    expect(fitHint({ noTools: false, noVision: false }, vision, (m) => m.name)).toBeNull();
  });
});

/* ───────────── popover ranking */

describe("model popover ranking", () => {
  const sonnet = model("openrouter:anthropic/claude-sonnet-4.5", { name: "Claude Sonnet 4.5", family: "anthropic/claude-sonnet-4.5" });
  const sonnetDirect = model("anthropic:claude-sonnet-4-5", { name: "Claude Sonnet 4.5", family: "anthropic/claude-sonnet-4.5" });
  const gpt = model("openrouter:openai/gpt-5", { name: "GPT-5", family: "openai/gpt-5" }, { reasoning: { control: "effort", canDisable: false, visible: "summary" } });
  const mini = model("openrouter:openai/gpt-5-mini", { name: "GPT-5 Mini", family: "openai/gpt-5-mini" });
  const local = model("ollama:qwen3:8b", { name: "qwen3:8b", local: true }, { tools: false, source: "default" });
  const all = [sonnet, sonnetDirect, gpt, mini, local];
  const byRef = Object.fromEntries(all.map((m) => [m.ref, m]));

  it("ranks favorites, then recent, then fuzzy score", () => {
    const r = rankModels("gpt", all, [mini.ref], [gpt.ref]).map((m) => m.ref);
    expect(r).toEqual([mini.ref, gpt.ref]);
    const r2 = rankModels("5", all, [sonnet.ref], []).map((m) => m.ref);
    expect(r2[0]).toBe(sonnet.ref);
    // no tiers: best fuzzy match first
    expect(rankModels("gpt-5 mini", all, [], [])[0].ref).toBe(mini.ref);
    expect(rankModels("zzz", all, [], [])).toEqual([]);
  });

  it("builds Favorites / Recent / Suggested sections without duplicates", () => {
    const s = popoverSections(all, byRef, { query: "", favorites: [gpt.ref, "openrouter:gone/model"], recent: [gpt.ref, mini.ref], needsTools: true, suggested: [sonnet.ref] });
    expect(s.map((x) => x.id)).toEqual(["favorites", "recent", "suggested"]);
    expect(s[0].models.map((m) => m.ref)).toEqual([gpt.ref]);
    expect(s[1].models.map((m) => m.ref)).toEqual([mini.ref]);
    expect(s[2].models[0].ref).toBe(sonnet.ref);
    const refs = s.flatMap((x) => x.models.map((m) => m.ref));
    expect(new Set(refs).size).toBe(refs.length);
    const none = popoverSections(all, byRef, { query: "", favorites: [], recent: [], needsTools: false });
    expect(none.map((x) => x.id)).toEqual(["all"]);
  });

  it("scopes a query to a provider with 'id:'", () => {
    expect(parseScopedQuery("anthropic: sonnet", ["anthropic", "openrouter"])).toEqual({ provider: "anthropic", text: "sonnet" });
    expect(parseScopedQuery("foo: bar", ["anthropic"])).toEqual({ provider: null, text: "foo: bar" });
    const s = popoverSections(all, byRef, { query: "anthropic:", favorites: [], recent: [], needsTools: false, providerIds: ["anthropic", "openrouter", "ollama"] });
    expect(s[0].models.map((m) => m.ref)).toEqual([sonnetDirect.ref]);
  });

  it("groups families with remembered and preferred routes", () => {
    const rows = buildFamilyRows(all, { familyRoutes: {}, preferDirect: true });
    const fam = rows.find((r) => r.key === "anthropic/claude-sonnet-4.5")!;
    expect(fam.routes.map((m) => m.ref)).toEqual([sonnet.ref, sonnetDirect.ref]);
    expect(fam.primary.ref).toBe(sonnetDirect.ref);
    expect(preferredRoute(fam.key, fam.routes, { familyRoutes: {}, preferDirect: false }).ref).toBe(sonnet.ref);
    expect(preferredRoute(fam.key, fam.routes, { familyRoutes: { [fam.key]: sonnet.ref }, preferDirect: true }).ref).toBe(sonnet.ref);
    expect(rows.length).toBe(4);
  });

  it("filters by facets and sorts with missing values last", () => {
    const priced = [
      model("openrouter:a/cheap", { name: "Cheap", price: { input: 0.1, output: 0.2 }, context_length: 32000, created: 100 }),
      model("openrouter:a/dear", { name: "Dear", price: { input: 5, output: 15 }, context_length: 200000, created: 300 }, { input: ["text", "image"] }),
      model("openrouter:a/free", { name: "Free one", free: true, created: 200 }, { tools: false }),
      model("openrouter:a/unpriced", { name: "Unpriced" }),
    ];
    const ids = ["openrouter"];
    const f = (p: Partial<typeof EMPTY_FILTER>) => filterModels(priced, { ...EMPTY_FILTER, ...p }, { providerIds: ids }).models.map((m) => m.name);
    expect(f({ caps: ["vision"] })).toEqual(["Dear"]);
    expect(f({ caps: ["tools", "free"] })).toEqual([]);
    expect(f({ maxPrice: 1 })).toEqual(["Cheap", "Free one"]);
    expect(f({ minContext: 100000 })).toEqual(["Dear"]);
    expect(f({ query: "dea" })).toEqual(["Dear"]);
    expect(f({ providers: ["anthropic"] })).toEqual([]);
    const rows = buildFamilyRows(priced, { familyRoutes: {}, preferDirect: true });
    expect(sortRows(rows, "input", "asc").map((r) => r.primary.name)).toEqual(["Free one", "Cheap", "Dear", "Unpriced"]);
    expect(sortRows(rows, "context", "desc").map((r) => r.primary.name)).toEqual(["Dear", "Cheap", "Free one", "Unpriced"]);
    expect(sortRows(rows, "released", "desc").map((r) => r.primary.name)).toEqual(["Dear", "Free one", "Cheap", "Unpriced"]);
    expect(sortRows(rows, "relevance", "asc", { favorites: ["openrouter:a/unpriced"] })[0].primary.name).toBe("Unpriced");
    expect(providerCounts(priced)).toEqual({ openrouter: 4 });
  });

  it("custom ids and /model lookup", () => {
    expect(customRefFromQuery("meta-llama/llama-4", byRef, ["openrouter"])).toBe("openrouter:meta-llama/llama-4");
    expect(customRefFromQuery("ollama:llama3", byRef, ["ollama"])).toBe("ollama:llama3");
    expect(customRefFromQuery(gpt.ref, byRef, ["openrouter"])).toBeNull();
    expect(customRefFromQuery("two words", byRef, [])).toBeNull();
    expect(findModelByQuery("gpt-5-mini", all, byRef, [], [])?.ref).toBe(mini.ref);
    expect(findModelByQuery(sonnet.ref, all, byRef, [], [])?.ref).toBe(sonnet.ref);
    expect(findModelByQuery("qwzx", all, byRef, [], [])).toBeUndefined();
  });
});

/* ───────────── think chip */

describe("think chip", () => {
  const effort: ReasoningCaps = { control: "effort", efforts: ["low", "medium", "high"], canDisable: true, visible: "summary" };
  const budget: ReasoningCaps = { control: "budget", budget: { min: 1024, max: 16000 }, canDisable: false, visible: "full" };

  it("offers Auto / Off / efforts or budgets from caps", () => {
    expect(thinkOptions(effort).map((o) => o.label)).toEqual(["Auto", "Off", "Low", "Medium", "High"]);
    expect(thinkOptions(budget).map((o) => o.value.kind)).toEqual(["auto", "budget", "budget", "budget"]);
    expect(thinkOptions({ control: "toggle", canDisable: true, visible: "full" }).map((o) => o.label)).toEqual(["Auto", "Off", "On"]);
  });

  it("writes exactly one reasoning control and reads it back", () => {
    let p = params();
    expect(readThink(p)).toEqual({ kind: "auto" });
    p = writeThink(p, { kind: "effort", effort: "high" });
    expect(p.enabled).toMatchObject({ "reasoning.effort": true, "reasoning.enabled": false, "reasoning.max_tokens": false });
    expect(readThink(p)).toEqual({ kind: "effort", effort: "high" });
    p = writeThink(p, { kind: "off" });
    expect(readThink(p)).toEqual({ kind: "off" });
    expect(p.values["reasoning.effort"]).toBe("high"); // kept while disabled
    p = writeThink(p, { kind: "budget", tokens: 8192 });
    expect(readThink(p)).toEqual({ kind: "budget", tokens: 8192 });
    expect(thinkChipLabel(readThink(p), budget)).toBe("8k");
    p = writeThink(p, { kind: "auto" });
    expect(readThink(p)).toEqual({ kind: "auto" });
    expect(thinkChipLabel({ kind: "effort", effort: "medium" }, effort)).toBe("Med");
  });
});

/* ───────────── image mode, voice */

describe("image mode and voice helpers", () => {
  it("toggles modalities and image options", () => {
    let p = writeImageMode(params(), true);
    expect(isImageMode(p)).toBe(true);
    expect(p.values.modalities).toEqual(["image", "text"]);
    p = writeImageOption(p, K_ASPECT, "16:9");
    expect(readImageOption(p, K_ASPECT)).toBe("16:9");
    p = writeImageMode(p, false);
    expect(isImageMode(p)).toBe(false);
    expect(readImageOption(p, K_ASPECT)).toBeNull();
  });

  it("picks a keyed transcription provider and encodes multipart", () => {
    const cfgs: ProviderConfig[] = [
      { id: "openrouter", kind: "openrouter", label: "OpenRouter", enabled: true },
      { id: "openai", kind: "openai", label: "OpenAI", enabled: true },
      { id: "groq", kind: "groq", label: "Groq", enabled: true },
    ];
    expect(pickTranscriber(cfgs, (id) => id === "openai")?.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(pickTranscriber(cfgs, () => true)?.providerId).toBe("groq");
    expect(pickTranscriber(cfgs, () => null)).toBeNull();
    const b64 = multipartBase64({ model: "m" }, { name: "a.webm", mime: "audio/webm", bytes: new Uint8Array([104, 105]) }, "XX");
    const text = Buffer.from(b64, "base64").toString("utf8");
    expect(text).toContain('--XX\r\nContent-Disposition: form-data; name="model"\r\n\r\nm\r\n');
    expect(text).toContain('filename="a.webm"\r\nContent-Type: audio/webm\r\n\r\nhi\r\n--XX--\r\n');
  });
});
