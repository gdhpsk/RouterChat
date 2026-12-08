import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetCommandsForTests,
  findSlash,
  getCommands,
  parseSlash,
  registerCommand,
  registerCommands,
  runCommand,
  setCommandContextProvider,
  type CommandContext,
  type CommandDef,
} from "../registry/commands";
import { commandsBoundTo, effectiveKeys, findConflicts, matchCommand, setBindingsSource } from "../registry/keymap";

const ctx: CommandContext = { activeConvId: "c1", view: "chat", focus: "other", running: false, hasApproval: false, source: "desktop" };

function cmd(id: string, extra: Partial<CommandDef> = {}): CommandDef {
  return { id, title: id, section: "General", run: () => {}, ...extra };
}

beforeEach(() => {
  __resetCommandsForTests();
  setBindingsSource(null);
});

describe("command registry", () => {
  it("registers and unregisters", () => {
    const off = registerCommand(cmd("app.newChat"));
    expect(getCommands().map((c) => c.id)).toEqual(["app.newChat"]);
    off();
    expect(getCommands()).toEqual([]);
  });

  it("returns a stable snapshot until the registry changes", () => {
    registerCommand(cmd("a"));
    const s1 = getCommands();
    expect(getCommands()).toBe(s1);
    registerCommand(cmd("b"));
    expect(getCommands()).not.toBe(s1);
  });

  it("rejects duplicate ids and duplicate slash names (dev throws)", () => {
    registerCommand(cmd("chat.compact", { slash: { name: "compact", hint: "Compact" } }));
    expect(() => registerCommand(cmd("chat.compact"))).toThrow(/already registered/);
    expect(() => registerCommand(cmd("other", { slash: { name: "/Compact", hint: "x" } }))).toThrow(/already registered/);
    expect(getCommands().length).toBe(1);
  });

  it("registerCommands is all-or-nothing", () => {
    registerCommand(cmd("taken"));
    expect(() => registerCommands([cmd("x1"), cmd("taken")])).toThrow();
    expect(getCommands().map((c) => c.id)).toEqual(["taken"]);
    expect(() => registerCommands([cmd("y1", { slash: { name: "dup", hint: "" } }), cmd("y2", { slash: { name: "dup", hint: "" } })])).toThrow();
    const off = registerCommands([cmd("z1"), cmd("z2")]);
    expect(getCommands().length).toBe(3);
    off();
    expect(getCommands().map((c) => c.id)).toEqual(["taken"]);
  });

  it("unregister of a stale handle never removes a newer registration", () => {
    const off = registerCommand(cmd("a"));
    off();
    registerCommand(cmd("a", { title: "new" }));
    off();
    expect(getCommands()[0]?.title).toBe("new");
  });
});

describe("slash commands", () => {
  it("parses slash text", () => {
    expect(parseSlash("/compact")).toEqual({ name: "compact", arg: "" });
    expect(parseSlash("/compact  focus on tests ")).toEqual({ name: "compact", arg: "focus on tests" });
    expect(parseSlash("  /Mode plan")).toEqual({ name: "mode", arg: "plan" });
    expect(parseSlash("/remember line one\nline two")).toEqual({ name: "remember", arg: "line one\nline two" });
    expect(parseSlash("hello /compact")).toBeNull();
    expect(parseSlash("/")).toBeNull();
    expect(parseSlash("/ compact")).toBeNull();
    expect(parseSlash("/usr/bin/env")).toBeNull();
  });

  it("finds by name with or without the slash, case-insensitively", () => {
    registerCommand(cmd("model.switch", { slash: { name: "model", hint: "Switch model" } }));
    expect(findSlash("model")?.id).toBe("model.switch");
    expect(findSlash("/MODEL")?.id).toBe("model.switch");
    expect(findSlash("review")).toBeUndefined();
  });
});

describe("runCommand", () => {
  it("returns false for unknown ids", async () => {
    expect(await runCommand("nope")).toBe(false);
  });

  it("refuses non-remoteSafe commands from remote", async () => {
    const run = vi.fn();
    registerCommand(cmd("app.settings", { run }));
    registerCommand(cmd("chat.compact", { run, slash: { name: "compact", hint: "", remoteSafe: true } }));
    registerCommand(cmd("chat.notsafe", { run, slash: { name: "notsafe", hint: "" } }));
    expect(await runCommand("app.settings", undefined, { source: "remote" })).toBe(false);
    expect(await runCommand("chat.notsafe", undefined, { source: "remote" })).toBe(false);
    expect(run).not.toHaveBeenCalled();
    expect(await runCommand("chat.compact", "tests", { source: "remote" })).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].source).toBe("remote");
    expect(run.mock.calls[0][1]).toBe("tests");
  });

  it("merges ctx overrides over the provider context and passes them to run", async () => {
    setCommandContextProvider(() => ({ activeConvId: "fromProvider", view: "workspace", focus: "messages", running: true, hasApproval: false }));
    const run = vi.fn();
    registerCommand(cmd("x", { run }));
    expect(await runCommand("x", "arg", { activeConvId: "override" })).toBe(true);
    const got = run.mock.calls[0][0] as CommandContext;
    expect(got.activeConvId).toBe("override");
    expect(got.view).toBe("workspace");
    expect(got.running).toBe(true);
    expect(got.source).toBe("desktop");
  });

  it("returns false when `when` fails", async () => {
    const run = vi.fn();
    registerCommand(cmd("approval.allow", { run, when: (c) => c.hasApproval }));
    expect(await runCommand("approval.allow", undefined, { hasApproval: false })).toBe(false);
    expect(await runCommand("approval.allow", undefined, { hasApproval: true })).toBe(true);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("returns false when run throws", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    registerCommand(
      cmd("bad", {
        run: () => {
          throw new Error("x");
        },
      }),
    );
    expect(await runCommand("bad", undefined, { source: "remote" })).toBe(false);
    err.mockRestore();
  });
});

describe("keys and conflicts", () => {
  it("supports several default keys and user overrides", () => {
    registerCommand(cmd("app.focusComposer", { keys: ["Ctrl+L", "/"] }));
    registerCommand(cmd("pane.terminal", { keys: ["ctrl+`", "Alt+4"] }));
    expect(effectiveKeys("app.focusComposer")).toEqual(["Ctrl+L", "/"]);
    expect(effectiveKeys("pane.terminal")).toEqual(["Ctrl+`", "Alt+4"]);
    setBindingsSource(() => ({ "app.focusComposer": "Ctrl+Shift+L", "pane.terminal": null }));
    expect(effectiveKeys("app.focusComposer")).toEqual(["Ctrl+Shift+L"]);
    expect(effectiveKeys("pane.terminal")).toEqual([]);
    expect(effectiveKeys("unknown")).toEqual([]);
  });

  it("finds conflicts across multi-key bindings and ignores external commands", () => {
    registerCommand(cmd("pane.files", { keys: "Alt+1" }));
    registerCommand(cmd("pane.terminal", { keys: ["Ctrl+`", "Alt+4"] }));
    registerCommand(cmd("custom.four", { keys: "alt+4" }));
    registerCommand(cmd("desktop.quickAsk", { keys: "Alt+1", external: true }));
    const c = findConflicts();
    expect(c).toEqual([{ keys: "Alt+4", ids: ["pane.terminal", "custom.four"] }]);
    expect(commandsBoundTo("Alt+4", "custom.four").map((d) => d.id)).toEqual(["pane.terminal"]);
  });

  it("user overrides create and resolve conflicts", () => {
    registerCommand(cmd("a", { keys: "Ctrl+K" }));
    registerCommand(cmd("b", { keys: "Ctrl+J" }));
    expect(findConflicts()).toEqual([]);
    setBindingsSource(() => ({ b: "Ctrl+K" }));
    expect(findConflicts()).toEqual([{ keys: "Ctrl+K", ids: ["a", "b"] }]);
  });
});

describe("matchCommand (modifier hygiene)", () => {
  beforeEach(() => {
    registerCommand(cmd("app.palette", { keys: "Ctrl+K" }));
    registerCommand(cmd("app.focusComposer", { keys: ["Ctrl+L", "/"] }));
    registerCommand(cmd("weird.ctrlalt", { keys: "Ctrl+Alt+P" }));
    registerCommand(cmd("composer.cyclePermission", { keys: "Shift+Tab", allowInInput: true, when: (c) => c.focus === "composer-empty" }));
    registerCommand(cmd("noinput", { keys: "Ctrl+E", allowInInput: false }));
    registerCommand(cmd("desktop.quickAsk", { keys: "Ctrl+Q", external: true }));
  });

  it("Ctrl combos fire in fields by default", () => {
    expect(matchCommand("Ctrl+K", ctx, true)?.id).toBe("app.palette");
    expect(matchCommand("Ctrl+E", ctx, true)).toBeNull();
    expect(matchCommand("Ctrl+E", ctx, false)?.id).toBe("noinput");
  });

  it("single keys only outside editable fields", () => {
    expect(matchCommand("/", ctx, false)?.id).toBe("app.focusComposer");
    expect(matchCommand("/", ctx, true)).toBeNull();
  });

  it("Ctrl+Alt never fires in editable fields", () => {
    expect(matchCommand("Ctrl+Alt+P", ctx, true)).toBeNull();
    expect(matchCommand("Ctrl+Alt+P", ctx, false)?.id).toBe("weird.ctrlalt");
  });

  it("allowInInput + when (Shift+Tab only in an empty composer)", () => {
    expect(matchCommand("Shift+Tab", { ...ctx, focus: "composer-empty" }, true)?.id).toBe("composer.cyclePermission");
    expect(matchCommand("Shift+Tab", { ...ctx, focus: "composer" }, true)).toBeNull();
  });

  it("external commands are skipped by the keymap", () => {
    expect(matchCommand("Ctrl+Q", ctx, false)).toBeNull();
  });
});
