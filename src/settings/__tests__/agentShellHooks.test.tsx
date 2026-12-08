import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { ShellInfo } from "../../core/rust";
import { settingsStore } from "../../state/stores";
import { SECTION_META } from "../entries";
import { flattenHits, searchSettings } from "../search";
import AgentSection, { FALLBACK_AGENT_SHELLS, shellSelectOptions } from "../sections/Agent";

const sections = SECTION_META.map((m) => ({ id: m.id, title: m.title, entries: m.entries }));

const origSettings = settingsStore.get();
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

afterEach(() => {
  settingsStore.set(origSettings);
});

describe("Settings ▸ Agent: Default shell & Lifecycle hooks", () => {
  it("renders Default shell and Lifecycle hooks controls with schema hint and anchors", () => {
    const html = renderToStaticMarkup(<AgentSection />);
    expect(html).toContain('data-anchor="agent-shell"');
    expect(html).toContain("Default shell");
    expect(html).toContain("Windows PowerShell");
    expect(html).toContain('data-anchor="agent-hooks"');
    expect(html).toContain("Lifecycle hooks");
    expect(html).toContain(".routerchat/hooks.json");
    expect(html).toContain("PreToolUse");
    expect(html).toContain("PostToolUse");
    expect(html).toContain("TurnEnd");
    expect(html).toContain("matcher");
    expect(html).toContain("command");
  });

  it("reflects settings.shell and settings.hooksEnabled state", () => {
    settingsStore.set((s) => ({ ...s, shell: "pwsh", hooksEnabled: false }));
    const html = renderToStaticMarkup(<AgentSection />);
    expect(html).toContain("PowerShell 7 (pwsh)");
    // hooks switch renders unchecked when hooksEnabled === false
    const hooksIdx = html.indexOf('data-anchor="agent-hooks"');
    const hooksSlice = html.slice(hooksIdx, hooksIdx + 1200);
    expect(hooksSlice).toContain('aria-checked="false"');
  });

  it("builds shell Select options from available shells and preserves configured fallback", () => {
    const detected: ShellInfo[] = [
      { id: "powershell", label: "Windows PowerShell", path: "powershell.exe", available: true },
      { id: "pwsh", label: "PowerShell 7 (pwsh)", path: "pwsh.exe", available: true },
      { id: "git-bash", label: "Git Bash", path: "bash.exe", available: false },
      { id: "wsl", label: "WSL", path: "wsl.exe", available: true },
    ];
    expect(shellSelectOptions(detected, "pwsh").map((o) => o.value)).toEqual(["powershell", "pwsh", "wsl"]);
    expect(shellSelectOptions([], undefined).map((o) => o.value)).toEqual(FALLBACK_AGENT_SHELLS.map((s) => s.id));
    const withMissing = shellSelectOptions(detected, "git-bash");
    expect(withMissing.find((o) => o.value === "git-bash")).toMatchObject({ label: "Git Bash", hint: "Not detected" });
  });

  it("is discoverable via Settings search for Default shell and Lifecycle hooks", () => {
    const shellHits = flattenHits(searchSettings("Default shell", sections));
    expect(shellHits[0]).toMatchObject({ sectionId: "agent", anchor: "agent-shell", label: "Default shell" });

    const pwshHits = flattenHits(searchSettings("pwsh", sections));
    expect(pwshHits.some((h) => h.anchor === "agent-shell")).toBe(true);

    const hookHits = flattenHits(searchSettings("Lifecycle hooks", sections));
    expect(hookHits[0]).toMatchObject({ sectionId: "agent", anchor: "agent-hooks", label: "Lifecycle hooks" });

    const preToolHits = flattenHits(searchSettings("PreToolUse", sections));
    expect(preToolHits.some((h) => h.anchor === "agent-hooks")).toBe(true);
  });
});
