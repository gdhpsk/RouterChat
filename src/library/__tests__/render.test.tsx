/** Server-render smoke tests (no DOM is installed): pickers and every Library tab in their initial state. */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Artifact, ChatMessage, Conversation, LibraryTab } from "../../core/types";
import { resetEnv } from "../../state/__tests__/env";
import { BUILTIN_ASSISTANTS } from "../../state/builtins";
import { artifactStore, convStore, libraryStore, msgStore, uiStore } from "../../state/stores";
import { ARTIFACTS_TAB_ITEM } from "../actions";
import { artifactSnippet, collectLoadedImages, filterArtifacts } from "../ArtifactsTab";
import { AssistantPicker } from "../AssistantPicker";
import LibraryPage from "../LibraryPage";
import { PromptPicker } from "../PromptPicker";

const html = (el: JSX.Element) => renderToStaticMarkup(el);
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

beforeEach(async () => {
  await resetEnv();
  libraryStore.set({
    projects: {
      pr1: { id: "pr1", name: "Thesis", emoji: "🎓", instructions: "Be academic.", knowledge: [{ id: "f1", name: "notes.pdf", mime: "application/pdf", size: 2048, tokens: 1200, chunkCount: 2, addedAt: 1 }], createdAt: 1, updatedAt: 2 },
    },
    assistants: Object.fromEntries(BUILTIN_ASSISTANTS.map((a) => [a.id, a])),
    prompts: { p1: { id: "p1", name: "Standup", body: "Yesterday: {{done}}", tags: ["work"], shortcut: "standup", createdAt: 1, updatedAt: 1 } },
    memory: { m1: { id: "m1", text: "Prefers metric units", scope: "global", source: "user", createdAt: 1, updatedAt: 1 } },
    loaded: true,
  });
});

describe("pickers", () => {
  it("assistant chip shows the current assistant", () => {
    const conv = { id: "c1", assistantId: BUILTIN_ASSISTANTS[0].id, messageCount: 0 } as unknown as Conversation;
    convStore.set({ byId: { c1: conv }, loaded: true });
    expect(html(<AssistantPicker convId="c1" />)).toContain(`Assistant: ${BUILTIN_ASSISTANTS[0].name}`);
    expect(html(<AssistantPicker convId={null} />)).toContain("Assistant: Default");
  });

  it("compact list marks the current assistant", () => {
    const out = html(<AssistantPicker convId={null} compact />);
    expect(out).toContain('role="listbox"');
    expect(out).toMatch(/aria-selected="true"[^>]*>.*Default/);
    for (const a of BUILTIN_ASSISTANTS) expect(out).toContain(a.name.replace(/'/g, "&#x27;"));
  });

  it("prompt picker lists templates, or the empty state", () => {
    expect(html(<PromptPicker onPick={() => {}} />)).toMatch(/Standup.*\/standup/);
    libraryStore.set((s) => ({ ...s, prompts: {} }));
    expect(html(<PromptPicker onPick={() => {}} />)).toContain("New prompt");
  });
});

describe("Library page", () => {
  const cases: [LibraryTab, string[]][] = [
    ["assistants", ["Assistants", "New assistant", BUILTIN_ASSISTANTS[3].name, "Duplicate to edit"]],
    ["prompts", ["Prompts", "Standup", "#work", "Insert"]],
    ["projects", ["Projects", "Thesis", "New chat in project", "1 file"]],
    ["memory", ["Memory", "Prefers metric units", "Incognito chats never read or write memory", "Everywhere"]],
  ];
  for (const [tab, texts] of cases) {
    it(`renders the ${tab} tab`, () => {
      uiStore.set((s) => ({ ...s, page: { kind: "library", tab } }));
      const out = html(<LibraryPage />);
      expect(out).toContain('aria-current="page"');
      for (const t of texts) expect(out).toContain(t);
    });
  }

  it("shows the empty states", () => {
    libraryStore.set({ projects: {}, assistants: {}, prompts: {}, memory: {}, loaded: true });
    uiStore.set((s) => ({ ...s, page: { kind: "library", tab: "prompts" } }));
    expect(html(<LibraryPage />)).toContain("Save prompts you reuse");
    uiStore.set((s) => ({ ...s, page: { kind: "library", tab: "projects" } }));
    expect(html(<LibraryPage />)).toContain("Group chats and files");
    uiStore.set((s) => ({ ...s, page: { kind: "library", tab: "memory" } }));
    expect(html(<LibraryPage />)).toContain("RouterChat remembers nothing yet.");
    // built-ins are always listed even when nothing is stored
    uiStore.set((s) => ({ ...s, page: { kind: "library", tab: "assistants" } }));
    expect(html(<LibraryPage />)).toContain(BUILTIN_ASSISTANTS[0].name);
    // artifacts empty state
    artifactStore.set({ byId: {} });
    msgStore.set({ byConv: {} });
    uiStore.set((s) => ({ ...s, page: { kind: "library", tab: "assistants", itemId: ARTIFACTS_TAB_ITEM } }));
    expect(html(<LibraryPage />)).toContain("No artifacts yet");
  });

  it("renders the Artifacts tab with cross-chat artifacts and loaded generated images", () => {
    const conv1 = { id: "c1", title: "Landing page brainstorm", messageCount: 2 } as unknown as Conversation;
    const conv2 = { id: "c2", title: "Data pipeline", messageCount: 2 } as unknown as Conversation;
    convStore.set({ byId: { c1: conv1, c2: conv2 }, loaded: true });
    const a1: Artifact = {
      id: "a1",
      convId: "c1",
      title: "Pricing Table",
      type: "html",
      versions: [
        { content: "<h1>v1</h1>", msgId: "m1", createdAt: 100 },
        { content: "<h1>Pricing</h1>\n<p>Pro plan</p>", msgId: "m2", createdAt: 200 },
      ],
      createdAt: 100,
      updatedAt: 200,
    };
    const a2: Artifact = {
      id: "a2",
      convId: "c2",
      title: "ETL Script",
      type: "code",
      versions: [{ content: "def run():\n  return 42", language: "python", msgId: "m3", createdAt: 150 }],
      createdAt: 150,
      updatedAt: 150,
    };
    artifactStore.set({ byId: { a1, a2 } });
    const imgMsg = {
      id: "m4",
      convId: "c1",
      parentId: null,
      seq: 3,
      role: "assistant",
      content: "Here is the hero banner",
      images: ["https://example.com/hero.png"],
      createdAt: 300,
    } as ChatMessage;
    msgStore.set({ byConv: { c1: { byId: { m4: imgMsg }, status: "ready" } } });
    uiStore.set((s) => ({ ...s, page: { kind: "library", tab: "assistants", itemId: ARTIFACTS_TAB_ITEM } }));

    const out = html(<LibraryPage />);
    expect(out).toContain("Artifacts");
    expect(out).toContain("Pricing Table");
    expect(out).toContain("2 versions");
    expect(out).toContain("Landing page brainstorm");
    expect(out).toContain("ETL Script");
    expect(out).toContain("Code · python");
    expect(out).toContain("Open in chat");
    expect(out).toContain("Generated images");
    expect(out).toContain("Here is the hero banner");

    // pure filtering helpers
    expect(filterArtifacts([a1, a2], { c1: conv1, c2: conv2 }, { query: "python", type: null }).map((a) => a.id)).toEqual(["a2"]);
    expect(filterArtifacts([a1, a2], { c1: conv1, c2: conv2 }, { query: "", type: "html" }).map((a) => a.id)).toEqual(["a1"]);
    expect(artifactSnippet(a1)).toContain("Pricing");
    expect(collectLoadedImages(msgStore.get().byConv, { c1: conv1, c2: conv2 })).toHaveLength(1);
  });
});
