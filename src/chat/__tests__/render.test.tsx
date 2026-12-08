/**
 * Server-render smoke tests (no DOM is installed): the chat view, its rows and the Markdown pipeline render
 * from seeded stores without throwing and produce the expected copy.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ChatMessage, Conversation } from "../../core/types";
import { convStore, msgStore, runStore, uiStore } from "../../state/stores";
import { ChatView, loadMessageList } from "../ChatView";
import { ChatMarkdown } from "../markdown/Markdown";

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

/** the message list is a lazy chunk: render once to start loading it, then render the resolved tree */
async function renderChat(): Promise<string> {
  renderToStaticMarkup(<ChatView />);
  await loadMessageList();
  await new Promise((r) => setTimeout(r, 0));
  return renderToStaticMarkup(<ChatView />);
}

const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } });

function seed(messages: Omit<ChatMessage, "convId" | "seq">[], conv: Partial<Conversation> = {}): string {
  const id = "conv-render";
  const byId: Record<string, ChatMessage> = {};
  messages.forEach((m, i) => (byId[m.id] = { ...m, convId: id, seq: i + 1 }));
  const c: Conversation = {
    id,
    title: "Render test",
    titleSource: "user",
    mode: "workspace",
    model: "openrouter:openai/gpt-5",
    systemPrompt: "",
    params: { enabled: {}, values: {}, extraBody: "" },
    tools: { web: false, connectors: [], computer: false },
    createdAt: 1,
    updatedAt: 1,
    currentLeafId: messages[messages.length - 1]?.id ?? null,
    messageCount: messages.length,
    nextSeq: messages.length + 1,
    preview: "",
    totalCost: 0,
    totalTokens: 0,
    lastContextTokens: 0,
    workspace: "C:\\code\\app",
    ...conv,
  };
  convStore.set({ byId: { [id]: c }, loaded: true });
  msgStore.set({ byConv: { [id]: { byId, status: "ready" } } });
  runStore.set({ runs: {}, approvals: {}, queued: {} });
  uiStore.set((s) => ({ ...s, activeId: id, view: c.mode }));
  return id;
}

describe("ChatView render", () => {
  it("renders a tool turn with group header, final text and changes footer", async () => {
    seed([
      { id: "u1", parentId: null, role: "user", content: "Fix the bug", createdAt: 1000, turnId: "u1" },
      {
        id: "a1",
        parentId: "u1",
        role: "assistant",
        content: "Let me look.",
        createdAt: 2000,
        turnId: "u1",
        toolCalls: [call("c1", "read_file", { path: "src/a.ts" }), call("c2", "edit_file", { path: "src/a.ts" })],
        stats: { cost: 0.01 },
      },
      { id: "t1", parentId: "a1", role: "tool", content: "file text", createdAt: 3000, turnId: "u1", toolCallId: "c1", toolName: "read_file", toolStatus: "ok" },
      {
        id: "t2",
        parentId: "t1",
        role: "tool",
        content: "ok",
        createdAt: 4000,
        turnId: "u1",
        toolCallId: "c2",
        toolName: "edit_file",
        toolStatus: "ok",
        toolMeta: { path: "src/a.ts", added: 3, removed: 1, hunks: [{ type: "add", text: "x" }] },
      },
      {
        id: "a2",
        parentId: "t2",
        role: "assistant",
        content: "Fixed **it**.\n\n```ts\nconst a = 1;\n```",
        createdAt: 5000,
        turnId: "u1",
        stats: { cost: 0.02, durationMs: 1500, ref: "openrouter:openai/gpt-5", promptTokens: 10, completionTokens: 20 },
      },
    ]);
    const html = await renderChat();
    expect(html).toContain("Fix the bug");
    expect(html).toContain("Worked for");
    expect(html).toContain("2 steps");
    expect(html).toContain("$0.03");
    expect(html).toContain("1 file changed");
    expect(html).toContain("Undo turn");
    expect(html).toContain("<strong>it</strong>");
    expect(html).toContain("const a = 1;");
  });

  it("renders error rows by code and keeps partial text", async () => {
    seed([
      { id: "u1", parentId: null, role: "user", content: "Hi", createdAt: 1000, turnId: "u1" },
      { id: "a1", parentId: "u1", role: "assistant", content: "Partial answ", createdAt: 2000, turnId: "u1", error: "dropped", errorCode: "stream_dropped" },
    ]);
    const html = await renderChat();
    expect(html).toContain("Partial answ");
    expect(html).toContain("The reply was cut off.");
    expect(html).toContain("Continue");
  });

  it("renders the chat empty state for an empty conversation", async () => {
    seed([], { mode: "chat", workspace: undefined, messageCount: 0 });
    const html = await renderChat();
    expect(html).toContain("What can I help with?");
    expect(html).toContain("Explain a concept");
  });

  it("renders the workspace empty state when no folder is active", async () => {
    uiStore.set((s) => ({ ...s, activeId: null, view: "workspace" }));
    const html = await renderChat();
    expect(html).toContain("Open a folder to let an agent work in it");
  });
});

describe("ChatMarkdown render", () => {
  it("renders gfm, code, safe links and click-to-load remote images", () => {
    const md = "# Title\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n[site](https://example.com) [bad](javascript:alert(1))\n\n![pic](https://example.com/x.png)\n\n```mermaid\ngraph TD; A-->B\n```\n";
    const html = renderToStaticMarkup(<ChatMarkdown text={md} msgId="m1" />);
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("md-table");
    expect(html).toContain('href="https://example.com/"');
    expect(html).not.toContain("javascript:");
    expect(html).toContain("Image from example.com");
    expect(html).not.toContain('src="https://example.com/x.png"');
    expect(html).toContain("Rendering diagram");
  });

  it("skips raw HTML and renders the streaming tail inside an open fence as plain code", () => {
    const html = renderToStaticMarkup(<ChatMarkdown text={"<script>alert(1)</script>\n\nText\n\n```py\nprint(1)\n"} streaming />);
    expect(html).not.toContain("<script>");
    expect(html).toContain("print(1)");
    expect(html).toContain("md-codeblock-live");
  });
});
