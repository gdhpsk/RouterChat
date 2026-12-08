import { describe, expect, it } from "vitest";
import type { EngineEvent } from "../../core/engine";
import type { PendingApproval } from "../../core/types";
import {
  AnswerText,
  attentionUpdate,
  changedKeys,
  desktopSyncOf,
  focusFollowTarget,
  FOCUS_FOLLOW_MS,
  formatDuration,
  notificationFor,
  runQuitSequence,
  singleFlight,
  type NotifyContext,
} from "../policy";

const settings = { approvals: true, runFinished: true, minRunSeconds: 30, sound: false };
const ctx = (over: Partial<NotifyContext> = {}): NotifyContext => ({
  focused: false,
  settings,
  titleOf: (id) => (id === "c1" ? "Fix MCP reconnect" : "New chat"),
  ...over,
});

const approval = (over: Partial<PendingApproval> = {}): PendingApproval =>
  ({
    callId: "call1",
    convId: "c1",
    msgId: "m1",
    toolName: "run_command",
    source: "local",
    title: "Run npm test",
    reason: "",
    risk: "exec",
    outside: [],
    args: "{}",
    ...over,
  }) as PendingApproval;

const turnEnd = (durationMs: number, status: "ok" | "error" | "stopped" | "paused" = "ok"): EngineEvent => ({
  type: "turn:end",
  convId: "c1",
  turnId: "t1",
  status,
  durationMs,
});

describe("notification policy", () => {
  it("approval while unfocused → 'Approval needed' with the conversation title", () => {
    expect(notificationFor({ type: "approval:add", approval: approval() }, ctx())).toEqual({
      title: "Approval needed",
      body: "Fix MCP reconnect: Run npm test",
      convId: "c1",
    });
  });

  it("nothing while the window is focused", () => {
    expect(notificationFor({ type: "approval:add", approval: approval() }, ctx({ focused: true }))).toBeNull();
    expect(notificationFor(turnEnd(300_000), ctx({ focused: true }))).toBeNull();
  });

  it("respects the approvals / runFinished switches", () => {
    expect(notificationFor({ type: "approval:add", approval: approval() }, ctx({ settings: { ...settings, approvals: false } }))).toBeNull();
    expect(notificationFor(turnEnd(300_000), ctx({ settings: { ...settings, runFinished: false } }))).toBeNull();
  });

  it("finished runs notify only at or above minRunSeconds", () => {
    expect(notificationFor(turnEnd(29_999), ctx())).toBeNull();
    expect(notificationFor(turnEnd(30_000), ctx())).toEqual({ title: "Done", body: "Fix MCP reconnect (30s)", convId: "c1" });
    expect(notificationFor(turnEnd(134_000), ctx())?.body).toBe("Fix MCP reconnect (2m 14s)");
    expect(notificationFor(turnEnd(5_000), ctx({ settings: { ...settings, minRunSeconds: 0 } }))?.title).toBe("Done");
  });

  it("titles by status; a stopped run never notifies", () => {
    expect(notificationFor(turnEnd(60_000, "error"), ctx())?.title).toBe("Run failed");
    expect(notificationFor(turnEnd(60_000, "paused"), ctx())?.title).toBe("Paused");
    expect(notificationFor(turnEnd(60_000, "stopped"), ctx())).toBeNull();
  });

  it("silent conversations (quick ask) never notify", () => {
    const silent = (id: string) => id === "c1";
    expect(notificationFor({ type: "approval:add", approval: approval() }, ctx({ silent }))).toBeNull();
    expect(notificationFor(turnEnd(60_000), ctx({ silent }))).toBeNull();
  });

  it("ignores unrelated events", () => {
    expect(notificationFor({ type: "turn:start", convId: "c1", turnId: "t" }, ctx())).toBeNull();
    expect(notificationFor({ type: "approval:remove", convId: "c1", callId: "x", outcome: "once", by: "desktop" }, ctx())).toBeNull();
  });

  it("formats durations", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(45_400)).toBe("45s");
    expect(formatDuration(60_000)).toBe("1m 0s");
    expect(formatDuration(3_900_000)).toBe("1h 5m");
  });
});

describe("taskbar attention", () => {
  it("follows the count and flashes only for a new approval while unfocused", () => {
    expect(attentionUpdate(0, 0, false)).toBeNull();
    expect(attentionUpdate(0, 1, false)).toEqual({ count: 1, flash: true });
    expect(attentionUpdate(0, 1, true)).toEqual({ count: 1, flash: false });
    expect(attentionUpdate(2, 1, false)).toEqual({ count: 1, flash: false });
    expect(attentionUpdate(1, 0, false)).toEqual({ count: 0, flash: false });
  });
});

describe("focus-follows-notification", () => {
  const p = { convId: "c2", at: 1_000, activeAtNotify: "c1" };

  it("opens the notified conversation when focus returns within 60 s", () => {
    expect(focusFollowTarget(p, 1_000 + 5_000, "c1")).toBe("c2");
    expect(focusFollowTarget(p, 1_000 + FOCUS_FOLLOW_MS, "c1")).toBe("c2");
  });

  it("does nothing after 60 s", () => {
    expect(focusFollowTarget(p, 1_000 + FOCUS_FOLLOW_MS + 1, "c1")).toBeNull();
  });

  it("does nothing when the user switched conversations since", () => {
    expect(focusFollowTarget(p, 2_000, "c3")).toBeNull();
    expect(focusFollowTarget({ ...p, activeAtNotify: null }, 2_000, "c1")).toBeNull();
  });

  it("does nothing without a notification or when it is already active", () => {
    expect(focusFollowTarget(null, 2_000, "c1")).toBeNull();
    expect(focusFollowTarget({ ...p, convId: "c1" }, 2_000, "c1")).toBeNull();
  });

  it("works from an empty selection", () => {
    expect(focusFollowTarget({ ...p, activeAtNotify: null }, 2_000, null)).toBe("c2");
  });
});

describe("settings → Rust sync", () => {
  const base = {
    desktop: { closeToTray: false, quickAskHotkey: null, launchAtLogin: false, checkUpdates: true, updateChannel: "stable" as const },
    remote: { enabled: false } as never,
  };

  it("forces close-to-tray while remote control is on", () => {
    expect(desktopSyncOf(base).closeToTray).toBe(false);
    expect(desktopSyncOf({ ...base, remote: { enabled: true } as never }).closeToTray).toBe(true);
    expect(desktopSyncOf({ ...base, desktop: { ...base.desktop, closeToTray: true } }).closeToTray).toBe(true);
  });

  it("treats a blank hotkey as off", () => {
    expect(desktopSyncOf({ ...base, desktop: { ...base.desktop, quickAskHotkey: "  " } }).quickAskHotkey).toBeNull();
    expect(desktopSyncOf({ ...base, desktop: { ...base.desktop, quickAskHotkey: " Ctrl+Alt+Space " } }).quickAskHotkey).toBe("Ctrl+Alt+Space");
  });

  it("reports only changed keys", () => {
    const a = desktopSyncOf(base);
    expect(changedKeys(null, a)).toEqual(["closeToTray", "quickAskHotkey", "launchAtLogin", "remoteEnabled"]);
    expect(changedKeys(a, a)).toEqual([]);
    const b = desktopSyncOf({ ...base, remote: { enabled: true } as never });
    expect(changedKeys(a, b)).toEqual(["closeToTray", "remoteEnabled"]);
  });
});

describe("quit sequence (§3.12)", () => {
  it("runs hooks → flush → quit in order", async () => {
    const order: string[] = [];
    await runQuitSequence({
      runHooks: async () => {
        await Promise.resolve();
        order.push("hooks");
      },
      flush: async () => {
        await Promise.resolve();
        order.push("flush");
      },
      finish: async () => {
        order.push("quit");
      },
    });
    expect(order).toEqual(["hooks", "flush", "quit"]);
  });

  it("still quits when hooks or flush fail", async () => {
    const order: string[] = [];
    const logged: string[] = [];
    await runQuitSequence({
      runHooks: async () => {
        order.push("hooks");
        throw new Error("hook");
      },
      flush: async () => {
        order.push("flush");
        throw new Error("flush");
      },
      finish: async () => {
        order.push("quit");
      },
      log: (m) => logged.push(m),
    });
    expect(order).toEqual(["hooks", "flush", "quit"]);
    expect(logged).toHaveLength(2);
  });

  it("does not wait forever for a stuck flush", async () => {
    const order: string[] = [];
    await runQuitSequence({
      runHooks: async () => {},
      flush: () => new Promise<void>(() => {}),
      finish: async () => {
        order.push("quit");
      },
      flushTimeoutMs: 20,
    });
    expect(order).toEqual(["quit"]);
  });

  it("re-throws a failing final step (install errors reach the UI)", async () => {
    await expect(
      runQuitSequence({ runHooks: async () => {}, flush: async () => {}, finish: async () => Promise.reject(new Error("no update")) }),
    ).rejects.toThrow("no update");
  });

  it("a second quit request joins the running one", async () => {
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const quit = singleFlight(async () => {
      runs++;
      await gate;
    });
    const a = quit();
    const b = quit();
    expect(a).toBe(b);
    release();
    await a;
    expect(runs).toBe(1);
    await quit();
    expect(runs).toBe(2);
  });
});

describe("AnswerText", () => {
  it("concatenates messages in arrival order, skipping empty ones", () => {
    const t = new AnswerText();
    expect(t.empty).toBe(true);
    t.append("m1", "Hello ");
    t.append("m1", "world");
    t.append("m2", "");
    t.append("m3", "  ");
    t.append("m4", "Second");
    expect(t.text).toBe("Hello world\n\nSecond");
  });
});
