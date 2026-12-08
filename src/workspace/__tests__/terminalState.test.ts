import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../../core/types";
import {
  agentCommandsOf,
  agentTabs,
  commandOutputBody,
  commandOutputStatus,
  initialTerminalState,
  isAgentRunning,
  nextTabId,
  runningCount,
  stripAnsi,
  tabsForRoot,
  terminalReducer,
  type TerminalAction,
  type TerminalState,
} from "../terminalState";

const R = "C:\\code\\app";
const run = (s: TerminalState, ...as: TerminalAction[]) => as.reduce(terminalReducer, s);

describe("terminal tab reducer", () => {
  it("opens tabs with stable ids, default titles and selects the new one", () => {
    const s = run(initialTerminalState, { type: "open", root: R, now: 1 }, { type: "open", root: "c:\\CODE\\app\\", now: 2 }, { type: "open", root: "D:\\other", now: 3 });
    expect(s.tabs.map((t) => [t.id, t.title, t.status])).toEqual([
      ["t1", "PowerShell", "starting"],
      ["t2", "PowerShell 2", "starting"],
      ["t3", "PowerShell", "starting"],
    ]);
    // the same folder spelled differently shares one active slot
    expect(s.active["c:/code/app"]).toBe("t2");
    expect(s.active["d:/other"]).toBe("t3");
    expect(nextTabId(s)).toBe("t4");
    expect(tabsForRoot(s.tabs, R).map((t) => t.id)).toEqual(["t1", "t2"]);
  });

  it("tracks the PTY lifecycle", () => {
    let s = run(initialTerminalState, { type: "open", root: R, now: 1, title: "npm test" });
    expect(s.tabs[0].title).toBe("npm test");
    s = terminalReducer(s, { type: "started", id: "t1", ptyId: 7 });
    expect(s.tabs[0]).toMatchObject({ ptyId: 7, status: "running" });
    s = terminalReducer(s, { type: "exited", id: "t1", code: 0 });
    expect(s.tabs[0]).toMatchObject({ status: "exited", exitCode: 0 });
    const failed = run(initialTerminalState, { type: "open", root: R, now: 1 }, { type: "failed", id: "t1", error: "no shell" }, { type: "exited", id: "t1", code: 1 });
    expect(failed.tabs[0]).toMatchObject({ status: "error", error: "no shell" });
  });

  it("closing the selected tab selects its neighbour; closing others keeps the selection", () => {
    let s = run(initialTerminalState, { type: "open", root: R, now: 1 }, { type: "open", root: R, now: 2 }, { type: "open", root: R, now: 3 });
    s = terminalReducer(s, { type: "activate", root: R, id: "t2" });
    s = terminalReducer(s, { type: "close", id: "t2" });
    expect(s.tabs.map((t) => t.id)).toEqual(["t1", "t3"]);
    expect(s.active["c:/code/app"]).toBe("t3");
    s = terminalReducer(s, { type: "close", id: "t1" });
    expect(s.active["c:/code/app"]).toBe("t3");
    s = terminalReducer(s, { type: "close", id: "t3" });
    expect(s.active["c:/code/app"]).toBeNull();
    expect(terminalReducer(s, { type: "close", id: "nope" })).toBe(s);
  });

  it("renames (ignoring blank names) and returns the same state for no-ops", () => {
    let s = run(initialTerminalState, { type: "open", root: R, now: 1 });
    s = terminalReducer(s, { type: "rename", id: "t1", title: "  server  " });
    expect(s.tabs[0].title).toBe("server");
    expect(terminalReducer(s, { type: "rename", id: "t1", title: "  " })).toBe(s);
    expect(terminalReducer(s, { type: "activate", root: R, id: "t1" })).toBe(s);
    expect(terminalReducer(s, { type: "started", id: "zz", ptyId: 1 })).toBe(s);
  });

  it("records process states and marks vanished ones gone", () => {
    let s = terminalReducer(initialTerminalState, { type: "procs", list: [{ id: "a", running: true, seconds: 3.2 }], known: ["a", "b"] });
    expect(s.procs).toEqual({ a: { running: true, seconds: 3.2 }, b: "gone" });
    // same snapshot (sub-second change) keeps identity
    expect(terminalReducer(s, { type: "procs", list: [{ id: "a", running: true, seconds: 3.7 }], known: ["a", "b"] })).toBe(s);
    s = terminalReducer(s, { type: "procStopped", procId: "a" });
    expect(s.procs.a).toEqual({ running: false, seconds: 3.2 });
    expect(terminalReducer(s, { type: "procStopped", procId: "b" })).toBe(s);
  });
});

describe("agent background commands", () => {
  const m = (id: string, seq: number, meta: Record<string, unknown>, extra: Partial<ChatMessage> = {}): ChatMessage => ({
    id,
    convId: "c",
    parentId: null,
    seq,
    role: "tool",
    content: "Started in background",
    createdAt: seq,
    toolName: "run_command",
    toolStatus: "ok",
    toolCallId: `call-${id}`,
    toolMeta: meta,
    ...extra,
  });
  const byId = {
    a: m("a", 2, { background: true, id: "call-a", command: "npm run dev" }),
    b: m("b", 1, { background: true, command: "python -m http.server 8000 --bind 127.0.0.1" }),
    c: m("c", 3, { background: false, command: "npm test", exitCode: 0 }),
    d: m("d", 4, { background: true, command: "x" }, { toolName: "write_file" }),
  };

  it("derives read-only tabs from run_command tool messages", () => {
    const cmds = agentCommandsOf(byId);
    expect(cmds.map((c) => [c.procId, c.command])).toEqual([
      ["call-b", "python -m http.server 8000 --bind 127.0.0.1"],
      ["call-a", "npm run dev"],
    ]);
    const tabs = agentTabs({ "call-a": { running: true, seconds: 1 }, "call-b": "gone" }, "c", cmds);
    expect(tabs.map((t) => [t.id, t.title, isAgentRunning(t)])).toEqual([
      ["agent:call-b", "python -m http.server 8000…", false],
      ["agent:call-a", "npm run dev", true],
    ]);
  });

  it("counts running PTYs of the folder plus running agent commands", () => {
    const s = run(initialTerminalState, { type: "open", root: R, now: 1 }, { type: "open", root: R, now: 2 }, { type: "exited", id: "t2", code: 0 }, { type: "open", root: "D:\\x", now: 3 });
    const tabs = agentTabs({ "call-a": { running: true, seconds: 1 } }, "c", agentCommandsOf(byId));
    expect(runningCount(s, R, tabs)).toBe(2);
    expect(runningCount(s, null, [])).toBe(0);
  });
});

describe("command output helpers", () => {
  const text = "Process call-a (npm run dev) — running for 12s\n--- full output ---\n> dev\n\u001b[32mready\u001b[0m on http://localhost:5173\nprogress 10%\rprogress 100%\n";
  it("strips the header and ANSI codes, keeps the last carriage-return overwrite", () => {
    expect(stripAnsi(commandOutputBody(text))).toBe("> dev\nready on http://localhost:5173\nprogress 100%\n");
    expect(commandOutputBody("Process x (y) — exited with code 0\n--- full output ---\n(nothing new)")).toBe("");
    expect(commandOutputBody("plain")).toBe("plain");
  });
  it("reads the status from the header", () => {
    expect(commandOutputStatus(text)).toEqual({ running: true, exitCode: null });
    expect(commandOutputStatus("Process x (y) — exited with code 1\n")).toEqual({ running: false, exitCode: 1 });
    expect(commandOutputStatus("Process x (y) — exited with code ?\n")).toEqual({ running: false, exitCode: null });
    expect(commandOutputStatus("nothing")).toBeNull();
  });
});
