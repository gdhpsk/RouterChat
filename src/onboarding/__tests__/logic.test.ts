import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../storage/settings";
import { KEY_EMPTY, type KeyFieldState } from "../../settings/providers/keyState";
import { applyModelChoice, checklistDone, checklistVisible, clampStep, finishSettings, localLabel, providerStepView, QUICK_ASK_DEFAULT, tipKey } from "../logic";

const ollama = { id: "ollama", label: "Ollama", count: 3 };
const unverified: KeyFieldState = { kind: "unverified", error: "Saved, but couldn't verify the key: network", account: null };

describe("onboarding step 2 (connect a provider)", () => {
  it("offline without a local server: Retry and Skip for now", () => {
    const v = providerStepView({ online: false, key: KEY_EMPTY, hasStoredKey: false, locals: [] });
    expect(v.unreachable).toBe(true);
    expect(v.actions).toEqual(["retry", "skip"]);
  });

  it("offline with a detected local server: Retry and Continue with local models", () => {
    const v = providerStepView({ online: false, key: KEY_EMPTY, hasStoredKey: false, locals: [ollama] });
    expect(v.actions).toEqual(["retry", "continue-local"]);
  });

  it("key saved but OpenRouter unreachable counts as unreachable even when online", () => {
    const v = providerStepView({ online: true, key: unverified, hasStoredKey: true, locals: [] });
    expect(v.unreachable).toBe(true);
    expect(v.keyReady).toBe(true);
    expect(v.actions).toEqual(["retry", "skip"]);
  });

  it("online with a valid key: Continue", () => {
    const v = providerStepView({ online: true, key: { kind: "valid", account: null }, hasStoredKey: true, locals: [] });
    expect(v).toEqual({ unreachable: false, keyReady: true, actions: ["continue"] });
  });

  it("a valid key wins over a stale offline flag", () => {
    const v = providerStepView({ online: false, key: { kind: "valid", account: null }, hasStoredKey: true, locals: [] });
    expect(v.unreachable).toBe(false);
  });

  it("online, no key: Skip; with only a local server: Continue", () => {
    expect(providerStepView({ online: true, key: KEY_EMPTY, hasStoredKey: false, locals: [] }).actions).toEqual(["skip"]);
    expect(providerStepView({ online: true, key: KEY_EMPTY, hasStoredKey: false, locals: [ollama] }).actions).toEqual(["continue"]);
    expect(providerStepView({ online: true, key: KEY_EMPTY, hasStoredKey: true, locals: [] }).actions).toEqual(["continue"]);
  });

  it("local label", () => {
    expect(localLabel(ollama)).toBe("Use Ollama · 3 models");
    expect(localLabel({ ...ollama, count: 1 })).toBe("Use Ollama · 1 model");
    expect(localLabel({ ...ollama, count: 0 })).toBe("Use Ollama");
  });
});

describe("onboarding settings", () => {
  it("model choice sets both defaults and seeds favorites with the curated six", () => {
    const s = { ...DEFAULT_SETTINGS, favorites: ["openrouter:x/old", "openrouter:a/one"] };
    const next = applyModelChoice(s, "openrouter:a/one", ["openrouter:a/one", null, "openrouter:b/two"]);
    expect(next.defaultModels).toEqual({ chat: "openrouter:a/one", workspace: "openrouter:a/one" });
    expect(next.favorites).toEqual(["openrouter:a/one", "openrouter:b/two", "openrouter:x/old"]);
    // browse-all pick not among the curated ones is still a favorite
    expect(applyModelChoice(s, "groq:z", ["openrouter:a/one"]).favorites[0]).toBe("groq:z");
  });

  it("finish sets startup mode, quick ask and onboardingDone", () => {
    const a = finishSettings(DEFAULT_SETTINGS, { startupMode: "workspace", quickAsk: true });
    expect(a.startupMode).toBe("workspace");
    expect(a.desktop.quickAskHotkey).toBe(QUICK_ASK_DEFAULT);
    expect(a.onboardingDone).toBe(true);
    const b = finishSettings({ ...DEFAULT_SETTINGS, desktop: { ...DEFAULT_SETTINGS.desktop, quickAskHotkey: "Ctrl+Alt+Q" } }, { startupMode: null, quickAsk: true });
    expect(b.desktop.quickAskHotkey).toBe("Ctrl+Alt+Q");
    expect(b.startupMode).toBe(DEFAULT_SETTINGS.startupMode);
    expect(finishSettings(b, { startupMode: "chat", quickAsk: false }).desktop.quickAskHotkey).toBeNull();
  });

  it("clamps steps", () => {
    expect(clampStep(-1)).toBe(0);
    expect(clampStep(9)).toBe(3);
    expect(clampStep(Number.NaN)).toBe(0);
  });
});

describe("getting started checklist", () => {
  const base = { tips: [] as string[], anySent: false, anyWorkspace: false, connectors: 0, remoteOn: false };
  it("derives done items from state and remembered ticks", () => {
    const d = checklistDone({ ...base, anySent: true, tips: [tipKey("palette")] });
    expect(d).toEqual({ send: true, workspace: false, connector: false, phone: false, palette: true });
  });
  it("hides when dismissed, complete or older than 7 days", () => {
    const now = Date.UTC(2026, 11, 10);
    const done = checklistDone(base);
    expect(checklistVisible({ tips: [], since: now - 86_400_000, now, done })).toBe(true);
    expect(checklistVisible({ tips: ["getting-started"], since: now, now, done })).toBe(false);
    expect(checklistVisible({ tips: [], since: now - 8 * 86_400_000, now, done })).toBe(false);
    const all = { send: true, workspace: true, connector: true, phone: true, palette: true };
    expect(checklistVisible({ tips: [], since: now, now, done: all })).toBe(false);
  });
});
