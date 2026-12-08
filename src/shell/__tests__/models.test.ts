import { describe, expect, it } from "vitest";
import type { Conversation, PendingApproval, PendingQuestion, RunState, WorkspaceInfo, ChatMessage } from "../../core/types";
import { fuzzyScore } from "../../ui/fuzzy";
import { partitionTabs } from "../../ui/tabsOverflow";
import { branchLabel, buildBreadcrumb, hasOwnInstructions } from "../model/breadcrumb";
import {
  allowAllNeedsConfirm,
  approvalShortcutAllowed,
  ATTENTION_PRIORITY,
  contextTone,
  findSharedFolderConflict,
  needsReview,
  orderAttention,
  splitVisible,
  type AttentionKind,
} from "../model/attention";
import { mostRecentWorkspace, recentWorkspaces, resolveNewTarget } from "../model/newTarget";
import {
  adjacentConv,
  applyOrder,
  canRecompute,
  flattenRows,
  orderFromGroups,
  rangeSelect,
  sameOrder,
  stabilizeOrder,
  toggleSelect,
  visibleConvOrder,
} from "../model/sidebarOrder";
import { groupAgents, needsYouIds, turnCost } from "../model/agents";
import { breakpointFor, clamp, dockedBounds, inspectorBounds, paneShortcut, PANE_SHORTCUTS, selectedPane } from "../model/inspector";
import { decideEscape, type EscapeState } from "../model/escape";
import {
  applyChip,
  applyMessageFilter,
  buildSections,
  emptyText,
  filterConvIds,
  flattenSections,
  moveIndex,
  parsePaletteQuery,
  rankFuzzy,
  sectionsFor,
} from "../model/palette";
import { fmtElapsed, sameFolder, wsKey } from "../model/common";

/* ───────────────────────── fixtures */

let seq = 0;
function conv(p: Partial<Conversation> = {}): Conversation {
  seq++;
  return {
    id: p.id ?? `c${seq}`,
    title: `Chat ${seq}`,
    titleSource: "default",
    mode: "chat",
    model: "openrouter:x/y",
    systemPrompt: "",
    params: { enabled: {}, values: {}, extraBody: "" },
    tools: { web: false, connectors: [], computer: false },
    createdAt: 1000,
    updatedAt: 1000 + seq,
    currentLeafId: null,
    messageCount: 0,
    nextSeq: 0,
    preview: "",
    totalCost: 0,
    totalTokens: 0,
    lastContextTokens: 0,
    ...p,
  };
}

function run(convId: string, p: Partial<RunState> = {}): RunState {
  return { convId, status: "running", turnId: `t-${convId}`, startedAt: 100, step: 1, maxSteps: 50, ...p };
}

function approval(convId: string, p: Partial<PendingApproval> = {}): PendingApproval {
  return {
    callId: p.callId ?? `call-${convId}-${Math.random()}`,
    convId,
    msgId: "m",
    toolName: "run_command",
    source: { kind: "agent" },
    title: "Run command: npm test",
    reason: "Commands ask first",
    risk: "exec",
    outside: [],
    args: "{}",
    canAlways: true,
    alwaysKey: "run_command:npm",
    createdAt: 10,
    ...p,
  };
}

function question(convId: string, p: Partial<PendingQuestion> = {}): PendingQuestion {
  return {
    callId: p.callId ?? `qcall-${convId}-${Math.random()}`,
    convId,
    msgId: "m",
    questions: [
      {
        id: "q1",
        header: "Framework",
        question: "Which test runner?",
        options: [{ label: "Vitest", description: "Fast Vite-native runner" }, { label: "Jest" }],
      },
    ],
    createdAt: 12,
    ...p,
  };
}

const ws = (path: string, lastUsedAt: number, pinned?: boolean): WorkspaceInfo => ({ path, name: path.split("\\").pop() as string, lastUsedAt, pinned });

/* ───────────────────────── breadcrumb */

describe("breadcrumb model", () => {
  it("chat: mode then title, project segment when named", () => {
    const c = conv({ title: "Trip plan", projectId: "p1", tags: ["a", "b", "c", "d"] });
    const crumbs = buildBreadcrumb({ conv: c, projectName: "Thesis" });
    expect(crumbs.map((x) => x.kind)).toEqual(["mode", "project", "title"]);
    expect(crumbs[0]).toMatchObject({ label: "Chat", incognito: false });
    expect(crumbs[1]).toMatchObject({ label: "Thesis", projectId: "p1" });
    expect(crumbs[2]).toMatchObject({ label: "Trip plan", tags: ["a", "b"], extraTags: 2 });
  });

  it("workspace: folder name with branch ±dirty; missing hides the branch", () => {
    const c = conv({ mode: "workspace", workspace: "C:\\code\\routerchat\\", title: "Fix MCP" });
    const crumbs = buildBreadcrumb({ conv: c, git: { branch: "main", dirty: 3, isRepo: true } });
    expect(crumbs[1]).toMatchObject({ kind: "workspace", label: "routerchat", branchLabel: "main ±3", missing: false });
    const gone = buildBreadcrumb({ conv: c, git: { branch: "main", dirty: 3, isRepo: true }, folderMissing: true });
    expect(gone[1]).toMatchObject({ branchLabel: null, missing: true });
  });

  it("incognito badge, instructions indicator only when different from the default", () => {
    const c = conv({ incognito: true, systemPrompt: "Be brief" });
    const crumbs = buildBreadcrumb({ conv: c, defaultSystemPrompt: "Be brief" });
    expect(crumbs[0]).toMatchObject({ incognito: true });
    expect(crumbs[crumbs.length - 1]).toMatchObject({ hasInstructions: false });
    expect(hasOwnInstructions("Answer in French", "Be brief")).toBe(true);
    expect(hasOwnInstructions("  ", "")).toBe(false);
  });

  it("branch label variants", () => {
    expect(branchLabel(null)).toBeNull();
    expect(branchLabel({ branch: "dev", dirty: 0, isRepo: true })).toBe("dev");
    expect(branchLabel({ branch: null, dirty: 1, isRepo: true })).toBe("detached ±1");
    expect(branchLabel({ branch: "x", dirty: 1, isRepo: false })).toBeNull();
  });

  it("no conversation → no crumbs; empty title falls back", () => {
    expect(buildBreadcrumb({ conv: undefined })).toEqual([]);
    expect(buildBreadcrumb({ conv: conv({ title: "" }) }).pop()).toMatchObject({ label: "New chat" });
  });
});

/* ───────────────────────── attention */

describe("attention ordering", () => {
  it("orders by priority with stable order inside a kind, incl. the new rows", () => {
    const kinds: AttentionKind[] = ["plan-chip", "queued", "elsewhere", "interrupted", "connectors", "shared-folder", "folder-missing", "queued", "approval", "computer", "context"];
    const items = kinds.map((kind, i) => ({ kind, key: `${kind}-${i}` }));
    const out = orderAttention(items).map((x) => x.key);
    expect(out).toEqual([
      "approval-8",
      "computer-9",
      "folder-missing-6",
      "connectors-4",
      "shared-folder-5",
      "context-10",
      "queued-1",
      "queued-7",
      "interrupted-3",
      "elsewhere-2",
      "plan-chip-0",
    ]);
  });

  it("every kind has a rank; approval first, question alongside it, plan chip last", () => {
    expect(ATTENTION_PRIORITY[0]).toBe("approval");
    expect(ATTENTION_PRIORITY[1]).toBe("question");
    expect(ATTENTION_PRIORITY[ATTENTION_PRIORITY.length - 1]).toBe("plan-chip");
    expect(new Set(ATTENTION_PRIORITY).size).toBe(ATTENTION_PRIORITY.length);
    const ordered = orderAttention([
      { kind: "plan-proposal" as AttentionKind, key: "plan" },
      { kind: "question" as AttentionKind, key: "q" },
      { kind: "approval" as AttentionKind, key: "a" },
    ]);
    expect(ordered.map((x) => x.key)).toEqual(["a", "q", "plan"]);
  });

  it("shows at most 2 until expanded", () => {
    expect(splitVisible([1, 2, 3, 4], false)).toEqual({ visible: [1, 2], hidden: 2 });
    expect(splitVisible([1, 2, 3, 4], true)).toEqual({ visible: [1, 2, 3, 4], hidden: 0 });
    expect(splitVisible([1, 2], false)).toEqual({ visible: [1, 2], hidden: 0 });
  });

  it("context tone thresholds", () => {
    expect(contextTone(0.5)).toBe("neutral");
    expect(contextTone(0.85)).toBe("warn");
    expect(contextTone(0.95)).toBe("danger");
  });

  it("allow-all confirms for exec or outside paths", () => {
    expect(allowAllNeedsConfirm([{ risk: "write", outside: [] }])).toBe(false);
    expect(allowAllNeedsConfirm([{ risk: "write", outside: [] }, { risk: "exec", outside: [] }])).toBe(true);
    expect(allowAllNeedsConfirm([{ risk: "read", outside: ["D:\\x"] }])).toBe(true);
  });

  it("review is offered for diffs and long previews", () => {
    expect(needsReview({ kind: "diff", hunks: [] }, "{}")).toBe(true);
    expect(needsReview({ kind: "command", command: "npm test" }, "{}")).toBe(false);
    expect(needsReview({ kind: "command", command: "a\nb" }, "{}")).toBe(true);
    expect(needsReview(undefined, "x".repeat(500))).toBe(true);
  });
});

describe("approval shortcut focus rule (§2.5)", () => {
  const allowed = (focus: Parameters<typeof approvalShortcutAllowed>[0]["focus"], focusIsBody = false, hasApproval = true) =>
    approvalShortcutAllowed({ hasApproval, focus, focusIsBody });
  it("fires on the attention bar, message list, body and an empty composer", () => {
    expect(allowed("attention")).toBe(true);
    expect(allowed("messages")).toBe(true);
    expect(allowed("composer-empty")).toBe(true);
    expect(allowed("other", true)).toBe(true);
  });
  it("never fires with text in the composer, in other inputs or on other controls", () => {
    expect(allowed("composer")).toBe(false);
    expect(allowed("input")).toBe(false);
    expect(allowed("other", false)).toBe(false);
  });
  it("needs a visible approval", () => {
    expect(allowed("attention", false, false)).toBe(false);
  });
});

describe("shared-folder detection", () => {
  it("finds another running write-capable session on the same folder (case-insensitive)", () => {
    const me = conv({ id: "me", mode: "workspace", workspace: "C:\\Code\\App" });
    const other = conv({ id: "o", mode: "workspace", workspace: "c:\\code\\app\\", agentMode: "auto-edit", title: "Add tests" });
    const convs = { me, o: other };
    expect(findSharedFolderConflict("me", convs, { o: run("o") }, "ask")?.id).toBe("o");
  });
  it("ignores read-only / plan sessions, paused runs, other folders and itself", () => {
    const me = conv({ id: "me", mode: "workspace", workspace: "C:\\a" });
    const ro = conv({ id: "ro", mode: "workspace", workspace: "C:\\a", agentMode: "read-only" });
    const plan = conv({ id: "pl", mode: "workspace", workspace: "C:\\a", agentMode: "plan" });
    const paused = conv({ id: "pa", mode: "workspace", workspace: "C:\\a" });
    const elsewhere = conv({ id: "el", mode: "workspace", workspace: "C:\\b" });
    const convs = { me, ro, pl: plan, pa: paused, el: elsewhere };
    const runs = { me: run("me"), ro: run("ro"), pl: run("pl"), pa: run("pa", { status: "paused" }), el: run("el") };
    expect(findSharedFolderConflict("me", convs, runs, "ask")).toBeNull();
  });
  it("uses the default permission mode when the session has none", () => {
    const me = conv({ id: "me", mode: "workspace", workspace: "C:\\a" });
    const o = conv({ id: "o", mode: "workspace", workspace: "C:\\a" });
    expect(findSharedFolderConflict("me", { me, o }, { o: run("o") }, "read-only")).toBeNull();
    expect(findSharedFolderConflict("me", { me, o }, { o: run("o", { status: "waiting" }) }, "full")?.id).toBe("o");
  });
  it("chat conversations never conflict", () => {
    const me = conv({ id: "me" });
    expect(findSharedFolderConflict("me", { me }, {}, "ask")).toBeNull();
  });
});

/* ───────────────────────── palette */

describe("palette prefix parsing", () => {
  it("recognises every prefix", () => {
    expect(parsePaletteQuery(">needle")).toEqual({ mode: "messages", text: "needle", tags: [] });
    expect(parsePaletteQuery("/comp")).toEqual({ mode: "commands", text: "comp", tags: [] });
    expect(parsePaletteQuery("@src/app")).toEqual({ mode: "files", text: "src/app", tags: [] });
    expect(parsePaletteQuery("m:sonnet 4")).toEqual({ mode: "models", text: "sonnet 4", tags: [] });
    expect(parsePaletteQuery("M:gpt")).toMatchObject({ mode: "models", text: "gpt" });
    expect(parsePaletteQuery("!commit")).toEqual({ mode: "prompts", text: "commit", tags: [] });
  });
  it("tag: filters in the default mode", () => {
    expect(parsePaletteQuery("tag:Work rust lifetimes")).toEqual({ mode: "all", text: "rust lifetimes", tags: ["work"] });
    expect(parsePaletteQuery("  tag:a tag:b")).toEqual({ mode: "all", text: "", tags: ["a", "b"] });
    expect(parsePaletteQuery("mcp server")).toEqual({ mode: "all", text: "mcp server", tags: [] });
  });
  it("sections per mode", () => {
    expect(sectionsFor(parsePaletteQuery(""))).toEqual(["needs-you", "recent", "commands", "assistants"]);
    expect(sectionsFor(parsePaletteQuery("mcp"))).toEqual(["needs-you", "conversations", "commands", "assistants"]);
    expect(sectionsFor(parsePaletteQuery("tag:x"))).toEqual(["conversations"]);
    expect(sectionsFor(parsePaletteQuery(">x"))).toEqual(["messages"]);
    expect(sectionsFor(parsePaletteQuery("@x"))).toEqual(["files"]);
  });
  it("chips switch the prefix and keep the text", () => {
    expect(applyChip("mcp", ">")).toBe(">mcp");
    expect(applyChip(">mcp", "/")).toBe("/mcp");
    expect(applyChip("m:gpt", "@")).toBe("@gpt");
    expect(applyChip("", "m:")).toBe("m:");
    expect(applyChip("work", "tag:")).toBe("tag:work");
    expect(applyChip("", "tag:")).toBe("tag:");
    expect(applyChip("tag:a rust", ">")).toBe(">tag:a rust");
  });
  it("empty copy suggests message search", () => {
    expect(emptyText(parsePaletteQuery("foo"), "foo")).toBe("No chats match 'foo'. Search message contents with >foo");
    expect(emptyText(parsePaletteQuery("@x"), "@x")).toContain("No files");
  });
  it("parses inline role:, model:, and project: filters in message and default queries", () => {
    expect(parsePaletteQuery(">role:user model:claude project:alpha borrow checker")).toEqual({
      mode: "messages",
      text: "borrow checker",
      tags: [],
      role: "user",
      model: "claude",
      project: "alpha",
    });
    expect(parsePaletteQuery(">ROLE:Assistant needle")).toEqual({
      mode: "messages",
      text: "needle",
      tags: [],
      role: "assistant",
    });
    expect(parsePaletteQuery("model:sonnet project:thesis rust")).toEqual({
      mode: "all",
      text: "rust",
      tags: [],
      model: "sonnet",
      project: "thesis",
    });
    expect(sectionsFor(parsePaletteQuery("model:sonnet"))).toEqual(["conversations"]);
    expect(sectionsFor(parsePaletteQuery("project:thesis"))).toEqual(["conversations"]);
    // applyMessageFilter toggles role and inserts model:/project:
    expect(applyMessageFilter(">hello", "role:user")).toBe(">role:user hello");
    expect(applyMessageFilter(">role:user hello", "role:user")).toBe(">hello");
    expect(applyMessageFilter(">role:user hello", "role:assistant")).toBe(">role:assistant hello");
    expect(applyMessageFilter(">hello", "model:")).toBe(">hello model:");
    expect(applyMessageFilter(">hello model:gpt", "model:")).toBe(">hello model:gpt");
    // filterConvIds matches model substring and project name
    const convs = {
      c1: conv({ id: "c1", model: "openrouter:anthropic/claude-sonnet-4", projectId: "p1" }),
      c2: conv({ id: "c2", model: "openrouter:openai/gpt-4o", projectId: "p2" }),
      c3: conv({ id: "c3", model: "openrouter:anthropic/claude-opus-4" }),
    };
    const projects = { p1: { name: "Alpha Docs" }, p2: { name: "Beta" } };
    expect(filterConvIds(convs, projects, {})).toBeUndefined();
    expect(filterConvIds(convs, projects, { model: "claude" })?.sort()).toEqual(["c1", "c3"]);
    expect(filterConvIds(convs, projects, { project: "alpha" })).toEqual(["c1"]);
    expect(filterConvIds(convs, projects, { model: "claude", project: "beta" })).toEqual([]);
  });
});

describe("palette ranking and merging", () => {
  it("fuzzy ranking prefers title matches, drops non-matches, keeps order without a query", () => {
    const items = [
      { title: "Toggle theme", kw: ["dark"] },
      { title: "New chat", kw: ["create"] },
      { title: "Settings: Connectors", kw: ["mcp"] },
    ];
    const ranked = rankFuzzy(items, "conn", (i) => [i.title, ...i.kw], fuzzyScore).map((r) => r.item.title);
    expect(ranked[0]).toBe("Settings: Connectors");
    expect(ranked).not.toContain("Toggle theme");
    expect(rankFuzzy(items, "", (i) => [i.title], fuzzyScore).map((r) => r.item.title)).toEqual(items.map((i) => i.title));
    // keyword-only match still ranks (weighted lower)
    expect(rankFuzzy(items, "mcp", (i) => [i.title, ...i.kw], fuzzyScore).map((r) => r.item.title)).toEqual(["Settings: Connectors"]);
  });

  it("de-duplicates across sections in section order and caps 6 / 20", () => {
    const conv = (id: string) => ({ key: `conv:${id}` });
    const many = Array.from({ length: 30 }, (_, i) => conv(`x${i}`));
    const sections = buildSections({ recent: [conv("a"), conv("b")], "needs-you": [conv("a")], conversations: many }, false);
    expect(sections.map((s) => s.id)).toEqual(["needs-you", "recent", "conversations"]);
    expect(sections[0].items).toEqual([conv("a")]);
    expect(sections[1].items).toEqual([conv("b")]);
    expect(sections[2].items).toHaveLength(6);
    const typed = buildSections({ conversations: many }, true);
    expect(typed[0].items).toHaveLength(20);
    const override = buildSections({ commands: many }, true, { commands: 50 });
    expect(override[0].items).toHaveLength(30);
    expect(flattenSections(sections)).toHaveLength(8);
  });

  it("keyboard index wraps", () => {
    expect(moveIndex(0, 3, -1)).toBe(2);
    expect(moveIndex(2, 3, 1)).toBe(0);
    expect(moveIndex(-1, 3, 1)).toBe(0);
    expect(moveIndex(0, 0, 1)).toBe(-1);
  });
});

/* ───────────────────────── Ctrl+N */

describe("Ctrl+N target resolution", () => {
  const list = [ws("C:\\old", 1), ws("C:\\recent", 5), ws("C:\\mid", 3)];
  it("Chat view → plain chat", () => {
    expect(resolveNewTarget("chat", conv({ mode: "workspace", workspace: "C:\\x" }), list)).toEqual({ kind: "chat" });
  });
  it("Workspace view → active conversation's folder first", () => {
    expect(resolveNewTarget("workspace", conv({ mode: "workspace", workspace: "C:\\mid" }), list)).toEqual({ kind: "workspace", path: "C:\\mid" });
  });
  it("…else the most recently used workspace (skipping missing folders)", () => {
    expect(resolveNewTarget("workspace", conv(), list)).toEqual({ kind: "workspace", path: "C:\\recent" });
    expect(resolveNewTarget("workspace", undefined, list, new Set([wsKey("C:\\recent")]))).toEqual({ kind: "workspace", path: "C:\\mid" });
    expect(resolveNewTarget("workspace", conv({ mode: "workspace", workspace: "C:\\gone" }), list, new Set([wsKey("c:\\gone")]))).toEqual({ kind: "workspace", path: "C:\\recent" });
  });
  it("…else the Open-folder dialog", () => {
    expect(resolveNewTarget("workspace", undefined, [])).toEqual({ kind: "open-folder" });
  });
  it("recent folders: pinned first, then by last use", () => {
    expect(recentWorkspaces([ws("C:\\a", 1, true), ws("C:\\b", 9), ws("C:\\c", 5)]).map((w) => w.path)).toEqual(["C:\\a", "C:\\b", "C:\\c"]);
    expect(mostRecentWorkspace([])).toBeUndefined();
  });
});

/* ───────────────────────── sidebar */

describe("sidebar stable order (§2.3)", () => {
  const g = (id: string, convIds: string[]) => ({ id, convIds });
  it("keeps the previous order while not recomputing; adopts the live order on a trigger", () => {
    const first = orderFromGroups([g("ws:a", ["1", "2", "3"]), g("ws:b", ["4"])]);
    // conversation 3 became the most recent and group b was used more recently
    const live = [g("ws:b", ["4"]), g("ws:a", ["3", "1", "2"])];
    const frozen = stabilizeOrder(first, live, false);
    expect(frozen.groups).toEqual(["ws:a", "ws:b"]);
    expect(frozen.rows["ws:a"]).toEqual(["1", "2", "3"]);
    const fresh = stabilizeOrder(frozen, live, true);
    expect(fresh.groups).toEqual(["ws:b", "ws:a"]);
    expect(fresh.rows["ws:a"]).toEqual(["3", "1", "2"]);
  });

  it("membership stays live: new rows on top, removed rows disappear, new groups at their live index", () => {
    const prev = orderFromGroups([g("a", ["1", "2"]), g("c", ["9"])]);
    const live = [g("a", ["5", "2"]), g("b", ["7"]), g("c", ["9"])];
    const next = stabilizeOrder(prev, live, false);
    expect(next.rows.a).toEqual(["5", "2"]);
    expect(next.groups).toEqual(["a", "b", "c"]);
    const arranged = applyOrder(live, next);
    expect(arranged.map((x) => x.id)).toEqual(["a", "b", "c"]);
  });

  it("no re-order while hovered or focused; applies once the pointer and focus leave; forced triggers apply", () => {
    expect(canRecompute({ pending: true, hovered: true, focused: false })).toBe(false);
    expect(canRecompute({ pending: true, hovered: false, focused: true })).toBe(false);
    expect(canRecompute({ pending: true, hovered: false, focused: false })).toBe(true);
    expect(canRecompute({ pending: false, hovered: false, focused: false })).toBe(false);
    expect(canRecompute({ pending: true, hovered: true, focused: true, force: true })).toBe(true);
  });

  it("window focus re-orders (simulated epoch flow)", () => {
    let order = orderFromGroups([g("a", ["1", "2"])]);
    let applied = 0;
    let epoch = 0;
    const live = [g("a", ["2", "1"])];
    const step = (hovered: boolean) => {
      const recompute = canRecompute({ pending: applied !== epoch, hovered, focused: false });
      order = stabilizeOrder(order, live, recompute);
      if (recompute) applied = epoch;
    };
    step(false);
    expect(order.rows.a).toEqual(["1", "2"]); // no trigger yet
    epoch++; // window focus while hovered
    step(true);
    expect(order.rows.a).toEqual(["1", "2"]);
    step(false); // pointer left
    expect(order.rows.a).toEqual(["2", "1"]);
  });

  it("sameOrder compares deeply", () => {
    const a = orderFromGroups([g("a", ["1", "2"])]);
    expect(sameOrder(a, orderFromGroups([g("a", ["1", "2"])]))).toBe(true);
    expect(sameOrder(a, orderFromGroups([g("a", ["2", "1"])]))).toBe(false);
  });

  it("flattening: headers count as rows, collapsed groups contribute only their header", () => {
    const groups = [{ id: "a", convIds: ["1", "2"], collapsible: true }, { id: "b", convIds: ["3"], collapsible: false }];
    expect(flattenRows(groups, {}).map((r) => r.key)).toEqual(["h:a", "c:a:1", "c:a:2", "h:b", "c:b:3"]);
    expect(flattenRows(groups, { a: true }).map((r) => r.key)).toEqual(["h:a", "h:b", "c:b:3"]);
    expect(visibleConvOrder(groups, { a: true })).toEqual(["3"]);
  });

  it("prev/next and selection helpers", () => {
    const order = ["1", "2", "3"];
    expect(adjacentConv(order, "1", -1)).toBe("3");
    expect(adjacentConv(order, "3", 1)).toBe("1");
    expect(adjacentConv(order, null, 1)).toBe("1");
    expect(adjacentConv([], "1", 1)).toBeNull();
    expect(rangeSelect(order, "3", "1")).toEqual(["1", "2", "3"]);
    expect(rangeSelect(order, null, "2")).toEqual(["2"]);
    expect(toggleSelect(["1"], "2")).toEqual(["1", "2"]);
    expect(toggleSelect(["1", "2"], "1")).toEqual(["2"]);
  });
});

/* ───────────────────────── agents */

describe("Agents sheet grouping", () => {
  it("groups Needs you · Running · Paused / error across modes", () => {
    const a = conv({ id: "a", mode: "workspace", workspace: "C:\\code\\app" });
    const b = conv({ id: "b", projectId: "p" });
    const c = conv({ id: "c" });
    const d = conv({ id: "d" });
    const e = conv({ id: "e", plan: { msgId: "m", markdown: "#", status: "pending", createdAt: 5 } });
    const idle = conv({ id: "idle" });
    const runs = { a: run("a", { status: "waiting" }), b: run("b"), c: run("c", { status: "paused", pausedReason: "max-steps" }), d: run("d", { status: "error", error: "boom" }) };
    const approvals = { x: approval("a", { callId: "x", createdAt: 20 }), y: approval("a", { callId: "y", createdAt: 15 }) };
    const groups = groupAgents({ a, b, c, d, e, idle }, runs, approvals, (id) => (id === "p" ? "Thesis" : undefined));
    expect(groups.map((g) => g.id)).toEqual(["needs-you", "running", "paused"]);
    const needs = groups[0].rows;
    expect(needs.map((r) => r.convId).sort()).toEqual(["a", "e"]);
    const ra = needs.find((r) => r.convId === "a");
    expect(ra).toMatchObject({ approvals: 2, where: "app" });
    expect(ra?.approval?.callId).toBe("y"); // oldest first
    expect(groups[1].rows.map((r) => r.convId)).toEqual(["b"]);
    expect(groups[1].rows[0].where).toBe("Thesis");
    expect(groups[2].rows.map((r) => r.status).sort()).toEqual(["error", "paused"]);
  });

  it("empty when nothing runs", () => {
    expect(groupAgents({ x: conv({ id: "x" }) }, {}, {})).toEqual([]);
  });

  it("turn cost sums the turn's assistant messages", () => {
    const m = (p: Partial<ChatMessage>): ChatMessage => ({ id: Math.random().toString(), convId: "c", parentId: null, seq: 0, role: "assistant", content: "", createdAt: 0, ...p });
    const msgs = [m({ turnId: "t", stats: { cost: 0.1 } }), m({ turnId: "t", stats: { cost: 0.05, costEstimated: true } }), m({ turnId: "u", stats: { cost: 9 } }), m({ turnId: "t", role: "tool" })];
    const r = turnCost(msgs, "t");
    expect(r.cost).toBeCloseTo(0.15);
    expect(r.estimated).toBe(true);
    expect(r.known).toBe(true);
    expect(turnCost(msgs, undefined).known).toBe(false);
  });

  it("needs-you ids: approvals, questions and plans, oldest first, unknown conversations ignored", () => {
    const a = conv({ id: "a" });
    const b = conv({ id: "b", plan: { msgId: "m", markdown: "", status: "pending", createdAt: 1 } });
    const qConv = conv({ id: "q" });
    const ids = needsYouIds({ a, b, q: qConv }, { x: approval("a", { createdAt: 50 }), z: approval("ghost") }, { qc: question("q", { callId: "qc", createdAt: 25 }) });
    expect(ids).toEqual(["b", "q", "a"]);
    const groups = groupAgents({ a, q: qConv }, {}, {}, undefined, { qc: question("q", { callId: "qc", createdAt: 25 }) });
    expect(groups).toHaveLength(1);
    expect(groups[0].id).toBe("needs-you");
    expect(groups[0].rows[0]).toMatchObject({ convId: "q", questions: 1 });
    expect(groups[0].rows[0].question?.callId).toBe("qc");
  });
});

/* ───────────────────────── inspector */

describe("inspector frame", () => {
  it("breakpoints", () => {
    expect(breakpointFor(1440)).toBe("wide");
    expect(breakpointFor(1280)).toBe("wide");
    expect(breakpointFor(1279)).toBe("mid");
    expect(breakpointFor(1024)).toBe("mid");
    expect(breakpointFor(960)).toBe("narrow");
  });

  it("width bounds: 320–560, wide panes up to 60 % of the window, yielding to the content column", () => {
    expect(inspectorBounds(1440, false)).toEqual({ min: 320, max: 560 });
    expect(inspectorBounds(2000, true)).toEqual({ min: 320, max: 1200 });
    expect(inspectorBounds(800, true)).toEqual({ min: 320, max: 560 });
    expect(dockedBounds({ min: 320, max: 560 }, 1300 - 248 - 520)).toEqual({ min: 320, max: 532 });
    expect(dockedBounds({ min: 320, max: 560 }, 100)).toEqual({ min: 320, max: 320 });
    expect(clamp(700, 320, 560)).toBe(560);
  });

  it("stable Alt+n mapping is tied to the pane id, not its position or mode", () => {
    expect(paneShortcut("files")).toBe("Alt+1");
    expect(paneShortcut("info")).toBe("Alt+7");
    // Info sits at position 15 in Chat (before Tune) but keeps Alt+7
    expect(PANE_SHORTCUTS.tune).toBe("Alt+5");
    // a registered command's binding wins; Alt+n preferred when several
    expect(paneShortcut("terminal", () => ["Ctrl+`", "Alt+4"])).toBe("Alt+4");
    expect(paneShortcut("tune", () => ["Ctrl+Shift+T"])).toBe("Ctrl+Shift+T");
    expect(paneShortcut("tune", () => [])).toBeUndefined();
    expect(paneShortcut("tune", () => null)).toBe("Alt+5");
  });

  it("selected tab falls back to the first available pane of the mode", () => {
    const chat = [{ id: "info" }, { id: "tune" }, { id: "artifacts" }];
    expect(selectedPane(chat, "files")).toBe("info");
    expect(selectedPane(chat, "artifacts")).toBe("artifacts");
    expect(selectedPane([], "files")).toBeNull();
  });

  it("overflow keeps the selected tab visible", () => {
    const widths = [80, 90, 70, 90, 60, 90, 60];
    const p = partitionTabs(widths, 300, 6, 32);
    expect(p.visible).toContain(6);
    expect(p.overflow.length).toBeGreaterThan(0);
  });
});

/* ───────────────────────── Esc rule */

describe("Esc rule steps 2–5", () => {
  const base: EscapeState = {
    pageOpen: false,
    fullscreen: false,
    inspectorOverlayOpen: false,
    findOpen: false,
    focus: "other",
    focusIsBody: true,
    running: false,
    armedAt: null,
    now: 10_000,
  };
  it("page back, fullscreen, overlay inspector, find bar in that order", () => {
    expect(decideEscape({ ...base, pageOpen: true, fullscreen: true, findOpen: true })).toBe("page-back");
    expect(decideEscape({ ...base, fullscreen: true, findOpen: true })).toBe("exit-fullscreen");
    expect(decideEscape({ ...base, inspectorOverlayOpen: true, findOpen: true })).toBe("close-inspector-overlay");
    expect(decideEscape({ ...base, findOpen: true, running: true })).toBe("close-find");
  });
  it("composer with text only blurs (even while running)", () => {
    expect(decideEscape({ ...base, focus: "composer", running: true })).toBe("blur-composer");
  });
  it("double Esc stops a running conversation from an empty composer, the list or body", () => {
    for (const focus of ["composer-empty", "messages"] as const) {
      expect(decideEscape({ ...base, focus, running: true })).toBe("arm-stop");
      expect(decideEscape({ ...base, focus, running: true, armedAt: 9_500 })).toBe("stop");
      expect(decideEscape({ ...base, focus, running: true, armedAt: 8_000 })).toBe("arm-stop");
    }
    expect(decideEscape({ ...base, running: true })).toBe("arm-stop");
    expect(decideEscape({ ...base, focusIsBody: false, running: true })).toBe("none");
    expect(decideEscape({ ...base, focus: "input", running: true })).toBe("none");
  });
  it("nothing to do otherwise", () => {
    expect(decideEscape(base)).toBe("none");
  });
});

describe("common helpers", () => {
  it("folder keys are case- and trailing-separator-insensitive", () => {
    expect(wsKey("C:\\Code\\App\\")).toBe("c:\\code\\app");
    expect(sameFolder("C:\\a", "c:\\A\\")).toBe(true);
    expect(sameFolder(undefined, "x")).toBe(false);
  });
  it("elapsed formatting", () => {
    expect(fmtElapsed(45_000)).toBe("45s");
    expect(fmtElapsed(72_000)).toBe("1m 12s");
    expect(fmtElapsed(2 * 3600_000 + 180_000)).toBe("2h 3m");
  });
});
