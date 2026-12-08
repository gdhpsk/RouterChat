/**
 * Server-render smoke test (no DOM available): the shell regions render from seeded stores, and the command
 * registrations / context provider / Esc handler work without a window.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Conversation, PendingApproval, PendingQuestion } from "../../core/types";
import { convStore, runStore, settingsStore, uiStore, initialUiState } from "../../state/stores";
import { getCommand, getCommands, __resetCommandsForTests } from "../../ui/registry/commands";
import { AttentionBar } from "../AttentionBar";
import { Sidebar } from "../Sidebar";
import { TitleBar } from "../TitleBar";
import { registerShell, shellEscape } from "../index";
import { shellCommands } from "../commands";

function conv(p: Partial<Conversation>): Conversation {
  return {
    id: "c1",
    title: "Fix MCP reconnect",
    titleSource: "user",
    mode: "workspace",
    workspace: "C:\\code\\routerchat",
    model: "openrouter:anthropic/claude-sonnet-4.5",
    systemPrompt: "",
    params: { enabled: {}, values: {}, extraBody: "" },
    tools: { web: false, connectors: [], computer: false },
    createdAt: 1,
    updatedAt: Date.now(),
    currentLeafId: "m1",
    messageCount: 3,
    nextSeq: 3,
    preview: "",
    totalCost: 0.21,
    totalTokens: 1000,
    lastContextTokens: 500,
    ...p,
  };
}

const approval: PendingApproval = {
  callId: "call1",
  convId: "c1",
  msgId: "m1",
  toolName: "run_command",
  source: { kind: "agent" },
  title: "Run command: npm test",
  reason: "Commands ask first",
  risk: "exec",
  outside: [],
  args: '{"command":"npm test"}',
  preview: { kind: "command", command: "npm test", cwd: "C:\\code\\routerchat" },
  canAlways: true,
  alwaysKey: "run_command:npm",
  createdAt: 5,
};

let unregister: () => void = () => {};

beforeAll(() => {
  // useLayoutEffect warnings are expected when server-rendering (no DOM in this test environment)
  const orig = console.error;
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => {
    if (typeof a[0] === "string" && a[0].includes("useLayoutEffect does nothing on the server")) return;
    orig(...a);
  });
  __resetCommandsForTests();
  unregister = registerShell();
  settingsStore.set((s) => ({ ...s, workspaces: [{ path: "C:\\code\\routerchat", name: "routerchat", lastUsedAt: 10 }] }));
  convStore.set({
    loaded: true,
    byId: {
      c1: conv({}),
      c2: conv({ id: "c2", title: "Add tests", updatedAt: Date.now() - 1000 }),
      c3: conv({ id: "c3", mode: "chat", workspace: undefined, title: "Trip plan", tags: ["travel"] }),
    },
  });
  runStore.set({ runs: { c1: { convId: "c1", status: "waiting", turnId: "t1", startedAt: 1, step: 2, maxSteps: 50 } }, approvals: { call1: approval }, queued: {} });
  uiStore.set({ ...initialUiState(), view: "workspace", activeId: "c1" });
});

afterAll(() => {
  vi.restoreAllMocks();
  unregister();
  __resetCommandsForTests();
});

describe("shell registrations", () => {
  it("registers every P09 command id of §4.6.2", () => {
    const ids = new Set(getCommands().map((c) => c.id));
    for (const id of [
      "app.palette", "app.newInView", "app.newChat", "app.newIncognito", "app.openFolder", "app.toggleSidebar", "app.toggleInspector",
      "app.prevConv", "app.nextConv", "app.searchMessages", "app.settings", "app.shortcuts", "app.focusComposer", "app.toggleTheme",
      "app.viewChat", "app.viewWorkspace", "app.agents", "app.library", "chat.rename", "chat.editInstructions", "chat.tags", "chat.pin",
      "chat.archive", "chat.delete", "chat.export.markdown", "chat.export.json", "chat.export.html", "chat.print", "chat.moveToProject",
      "chat.moveToWorkspace", "chat.detach", "chat.stop", "approval.allow", "approval.deny", "approval.allowAll", "approval.review",
      "workspace.locate", "app.artifacts",
    ]) expect(ids.has(id), id).toBe(true);
    expect(getCommand("app.help")?.slash?.name).toBe("help");
    expect(getCommand("app.openFolder")?.slash?.name).toBe("folder");
    expect(getCommand("app.settings")?.slash?.name).toBe("settings");
  });

  it("default keys follow §2.12", () => {
    const keys = Object.fromEntries(shellCommands().map((c) => [c.id, c.keys]));
    expect(keys["app.palette"]).toBe("Ctrl+K");
    expect(keys["app.focusComposer"]).toEqual(["Ctrl+L", "/"]);
    expect(keys["approval.allow"]).toBe("Ctrl+Enter");
    expect(keys["approval.deny"]).toBe("Ctrl+Shift+Backspace");
    expect(keys["app.prevConv"]).toBe("Ctrl+Shift+[");
    expect(keys["chat.stop"]).toBe("Ctrl+.");
  });

  it("no command is remote-safe (they act on the desktop UI)", () => {
    expect(shellCommands().some((c) => c.slash?.remoteSafe)).toBe(false);
  });

  it("Esc does nothing without a page, find bar or run focus", () => {
    expect(shellEscape({ activeConvId: "c3", view: "chat", focus: "input", running: false, hasApproval: false, source: "desktop" })).toBe(false);
  });
});

describe("shell regions render", () => {
  it("title bar: breadcrumb, needs-you, usage", () => {
    const html = renderToStaticMarkup(<TitleBar compact={false} />);
    expect(html).toContain("sh-titlebar");
    expect(html).toContain("Workspace");
    expect(html).toContain("routerchat");
    expect(html).toContain("Fix MCP reconnect");
    expect(html).toContain("$0.21");
  });

  it("sidebar: workspace groups, sessions and footer", () => {
    const html = renderToStaticMarkup(<Sidebar />);
    expect(html).toContain("New session");
    expect(html).toContain("routerchat");
    expect(html).toContain("Add tests");
    expect(html).toContain("Settings");
    expect(html).toContain("Library");
  });

  it("attention bar: approval card with source and actions", () => {
    const html = renderToStaticMarkup(<AttentionBar convId="c1" />);
    expect(html).toContain('data-rc-focus="attention"');
    expect(html).toContain("Run command: npm test");
    expect(html).toContain("Agent");
    expect(html).toContain("Allow");
    expect(html).toContain("Deny");
  });

  it("attention bar: interactive ask_user question card", () => {
    const pq: PendingQuestion = {
      callId: "q-call-1",
      convId: "c2",
      msgId: "m2",
      questions: [
        {
          id: "db",
          header: "Database",
          question: "Which database should we target?",
          options: [
            { label: "SQLite", description: "Embedded single-file DB" },
            { label: "Postgres", description: "Client-server SQL" },
          ],
        },
      ],
      createdAt: 10,
    };
    const prev = runStore.get();
    runStore.set({ ...prev, questions: { [pq.callId]: pq } });
    try {
      const html = renderToStaticMarkup(<AttentionBar convId="c2" />);
      expect(html).toContain("sh-question");
      expect(html).toContain("Database");
      expect(html).toContain("Which database should we target?");
      expect(html).toContain("SQLite");
      expect(html).toContain("Embedded single-file DB");
      expect(html).toContain("Other…");
      expect(html).toContain("Submit");
      expect(html).toContain("Dismiss");
    } finally {
      runStore.set(prev);
    }
  });
});
