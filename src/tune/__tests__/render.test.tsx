/**
 * Registration and server-render smoke tests (no DOM: jsdom is not installed). Checks that registerTune() registers the
 * panes, slot and commands of §4.6, and that the editor and the Info pane render their sections for typical states.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Conversation } from "../../core/types";
import { defaultParamState } from "../../params/state";
import { convStore } from "../../state/stores";
import { getCommand } from "../../ui/registry/commands";
import { getPane, getPanes } from "../../ui/registry/panes";
import { getSlot } from "../../ui/registry/slots";
import { registerTune, tuneBadge } from "../index";
import InfoPane from "../InfoPane";
import { setParam } from "../model";
import { TuneEditor } from "../TuneEditor";
import TunePane from "../TunePane";

const realError = console.error;
beforeAll(() => {
  console.error = (...args: unknown[]) => {
    if (typeof args[0] === "string" && args[0].includes("useLayoutEffect does nothing on the server")) return;
    realError(...args);
  };
});
afterAll(() => {
  console.error = realError;
});

function conv(over: Partial<Conversation> = {}): Conversation {
  return {
    id: "c1",
    title: "Test chat",
    titleSource: "user",
    mode: "chat",
    model: "openrouter:openai/gpt-4o",
    systemPrompt: "Be brief.",
    params: defaultParamState(),
    tools: { web: false, connectors: [], computer: false },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_100_000,
    currentLeafId: null,
    messageCount: 0,
    nextSeq: 0,
    preview: "",
    totalCost: 0,
    totalTokens: 0,
    lastContextTokens: 0,
    ...over,
  };
}

describe("registerTune", () => {
  it("registers panes, slot and commands, and unregisters them", () => {
    const off = registerTune();
    try {
      const tune = getPane("tune");
      const info = getPane("info");
      expect(tune).toMatchObject({ title: "Tune", order: 50, modes: ["chat", "workspace"] });
      expect(info).toMatchObject({ title: "Info", order: 70, orderByMode: { chat: 15, workspace: 70 } });
      // Info comes before Tune in Chat mode, after it in Workspace mode
      const chat = getPanes("chat").map((p) => p.id);
      expect(chat.indexOf("info")).toBeLessThan(chat.indexOf("tune"));
      const ws = getPanes("workspace").map((p) => p.id);
      expect(ws.indexOf("info")).toBeGreaterThan(ws.indexOf("tune"));
      expect(getSlot("tune-editor")).toBeTypeOf("function");
      expect(getCommand("pane.tune")).toMatchObject({ keys: "Alt+5", slash: { name: "params" } });
      expect(getCommand("pane.info")).toMatchObject({ keys: "Alt+7" });
      expect(getCommand("tune.previewRequest")?.when?.({ activeConvId: null, view: "chat", focus: "other", running: false, hasApproval: false, source: "desktop" })).toBe(false);
    } finally {
      off();
    }
    expect(getPane("tune")).toBeUndefined();
    expect(getCommand("pane.tune")).toBeUndefined();
  });

  it("badge counts the conversation's changed params", () => {
    convStore.set({ byId: { c1: conv({ params: setParam(setParam(defaultParamState(), "temperature", 0.2), "seed", 7) }) }, loaded: true });
    expect(tuneBadge("c1")).toBe(2);
    expect(tuneBadge("missing")).toBeNull();
    expect(tuneBadge(null)).toBeNull();
    convStore.set({ byId: {}, loaded: true });
  });
});

describe("render", () => {
  it("Tune pane without a conversation shows the empty state", () => {
    expect(renderToStaticMarkup(<TunePane convId={null} active />)).toContain("Nothing to tune");
  });

  it("conversation mode renders sending line, instructions, basics, providers, advanced and raw", () => {
    convStore.set({ byId: { c1: conv({ params: setParam(defaultParamState(), "temperature", 0.7) }) }, loaded: true });
    const html = renderToStaticMarkup(<TuneEditor mode="conversation" convId="c1" active={false} />);
    expect(html).toContain("Sending to");
    expect(html).toContain("openai/gpt-4o");
    expect(html).toContain("Chat Completions");
    expect(html).toContain("Instructions");
    expect(html).toContain("Be brief.");
    expect(html).toContain("Creativity (temperature)");
    expect(html).toContain("tn-row is-set");
    expect(html).toContain("Web search");
    expect(html).toContain("Providers (OpenRouter)");
    expect(html).toContain("Advanced");
    expect(html).toContain("Raw");
    // unknown model (not in the catalog in tests)
    expect(html).toContain("We don&#x27;t know which settings this model accepts");
    convStore.set({ byId: {}, loaded: true });
  });

  it("defaults mode has no instructions box and no providers table for local models", () => {
    const html = renderToStaticMarkup(<TuneEditor mode="defaults" value={defaultParamState()} onChange={() => {}} modelRef="ollama:llama3" />);
    expect(html).toContain("Default values for new chats");
    expect(html).not.toContain("Instructions for this chat");
    expect(html).not.toContain("Providers (");
  });

  it("Info pane renders the model card and the empty-stats note", () => {
    convStore.set({ byId: { c1: conv() }, loaded: true });
    const html = renderToStaticMarkup(<InfoPane convId="c1" active={false} />);
    expect(html).toContain("Model");
    expect(html).toContain("gpt-4o");
    expect(html).toContain("Stats appear after the first reply.");
    expect(html).toContain("Details");
    convStore.set({ byId: {}, loaded: true });
  });

  it("Info pane with messages shows conversation totals", () => {
    convStore.set({ byId: { c1: conv({ messageCount: 4, totalTokens: 12_345, totalCost: 0.0123 }) }, loaded: true });
    const html = renderToStaticMarkup(<InfoPane convId="c1" active={false} />);
    expect(html).toContain("Conversation");
    expect(html).toContain("12.3k");
    expect(html).toContain("$0.012");
    convStore.set({ byId: {}, loaded: true });
  });
});
