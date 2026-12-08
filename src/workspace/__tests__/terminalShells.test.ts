import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ShellInfo } from "../../core/rust";

let mockShells: ShellInfo[] | null = null;
let failShells = false;

vi.mock("../../core/tauri", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../core/tauri")>();
  return {
    ...real,
    isTauri: () => true,
    call: (cmd: string) => {
      if (cmd === "list_shells") {
        if (failShells) return Promise.reject(new Error("outside desktop"));
        return Promise.resolve(mockShells ?? []);
      }
      return Promise.reject(new Error(`unexpected command ${cmd}`));
    },
  };
});

const {
  FALLBACK_SHELLS,
  initialTerminalState,
  isTerminalEscapeKey,
  loadAvailableShells,
  resolveDefaultShell,
  shellTabBaseTitle,
  shouldPassKeyToApp,
  terminalReducer,
} = await import("../terminalState");

beforeEach(() => {
  mockShells = null;
  failShells = false;
});

describe("terminal shell selection", () => {
  const detected: ShellInfo[] = [
    { id: "powershell", label: "Windows PowerShell", path: "powershell.exe", available: true },
    { id: "pwsh", label: "PowerShell 7 (pwsh)", path: "pwsh.exe", available: true },
    { id: "git-bash", label: "Git Bash", path: "C:\\Program Files\\Git\\bin\\bash.exe", available: false },
    { id: "cmd", label: "Command Prompt", path: "cmd.exe", available: true },
    { id: "wsl", label: "WSL", path: "wsl.exe", available: false },
  ];

  it("loads only available shells from list_shells", async () => {
    mockShells = detected;
    const list = await loadAvailableShells();
    expect(list.map((s) => s.id)).toEqual(["powershell", "pwsh", "cmd"]);
  });

  it("falls back to Windows PowerShell when list_shells fails or returns none available", async () => {
    failShells = true;
    expect(await loadAvailableShells()).toEqual(FALLBACK_SHELLS);

    failShells = false;
    mockShells = [{ id: "wsl", label: "WSL", path: "wsl.exe", available: false }];
    expect(await loadAvailableShells()).toEqual(FALLBACK_SHELLS);
  });

  it("respects settings.shell when available and falls back otherwise", () => {
    expect(resolveDefaultShell("pwsh", detected)).toBe("pwsh");
    expect(resolveDefaultShell("git-bash", detected)).toBe("powershell");
    expect(resolveDefaultShell(undefined, detected)).toBe("powershell");
  });

  it("names and tracks tabs opened with a specific shell", () => {
    expect(shellTabBaseTitle("pwsh")).toBe("PowerShell 7");
    expect(shellTabBaseTitle("git-bash")).toBe("Git Bash");
    expect(shellTabBaseTitle("cmd")).toBe("Command Prompt");
    expect(shellTabBaseTitle("wsl")).toBe("WSL");
    expect(shellTabBaseTitle(undefined)).toBe("PowerShell");

    let s = terminalReducer(initialTerminalState, { type: "open", root: "C:\\app", shell: "git-bash", now: 1 });
    s = terminalReducer(s, { type: "open", root: "C:\\app", shell: "pwsh", now: 2 });
    expect(s.tabs.map((t) => [t.title, t.shell])).toEqual([
      ["Git Bash", "git-bash"],
      ["PowerShell 7 2", "pwsh"],
    ]);
  });
});

describe("terminal keyboard escape hatch", () => {
  const key = (p: Partial<KeyboardEvent>) => ({
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    key: "",
    code: "",
    ...p,
  });

  it("detects Ctrl+Shift+Escape as explicit focus escape hatch", () => {
    expect(isTerminalEscapeKey(key({ ctrlKey: true, shiftKey: true, key: "Escape" }))).toBe(true);
    expect(isTerminalEscapeKey(key({ key: "Escape" }))).toBe(false);
    expect(shouldPassKeyToApp(key({ ctrlKey: true, shiftKey: true, key: "Escape" }))).toBe(true);
  });

  it("passes global shortcuts (Alt+1..7, Ctrl+K, Ctrl+B, Ctrl+`) through to the app", () => {
    expect(shouldPassKeyToApp(key({ altKey: true, code: "Digit1", key: "1" }))).toBe(true);
    expect(shouldPassKeyToApp(key({ altKey: true, key: "7" }))).toBe(true);
    expect(shouldPassKeyToApp(key({ ctrlKey: true, key: "k" }))).toBe(true);
    expect(shouldPassKeyToApp(key({ ctrlKey: true, key: "b" }))).toBe(true);
    expect(shouldPassKeyToApp(key({ ctrlKey: true, code: "Backquote", key: "`" }))).toBe(true);
    // regular terminal input and Ctrl+C / Ctrl+Shift+C stay handled locally
    expect(shouldPassKeyToApp(key({ key: "a" }))).toBe(false);
    expect(shouldPassKeyToApp(key({ ctrlKey: true, key: "c" }))).toBe(false);
    expect(shouldPassKeyToApp(key({ ctrlKey: true, shiftKey: true, key: "C" }))).toBe(false);
    expect(shouldPassKeyToApp(key({ ctrlKey: true, shiftKey: true, key: "V" }))).toBe(false);
  });
});
