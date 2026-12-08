/**
 * Render smoke tests without a DOM (jsdom isn't installed): server-render every settings section, the settings page
 * (search results) and each onboarding step, so hook-order mistakes and bad store selectors fail here.
 */
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uiStore } from "../../state/stores";
import { registerSettings } from "../index";
import GeneralSection from "../sections/General";
import AppearanceSection from "../sections/Appearance";
import ProvidersSection from "../sections/Providers";
import ModelsSection from "../sections/Models";
import ChatDefaultsSection from "../sections/ChatDefaults";
import AgentSection from "../sections/Agent";
import ConnectorsSection from "../sections/Connectors";
import ComputerSection from "../sections/Computer";
import KeyboardSection from "../sections/Keyboard";
import UsageSection from "../sections/Usage";
import DataSection from "../sections/Data";
import AboutSection from "../sections/About";
import { SettingsPageImpl } from "../SettingsPage";
import { OnboardingImpl } from "../../onboarding/Onboarding";
import { GettingStartedImpl } from "../../onboarding/GettingStarted";
import { getCommand } from "../../ui/registry/commands";
import { getSettingsSections } from "../../ui/registry/settingsSections";
import { moveItem } from "../sections/Models";
import { normalizePrefix } from "../sections/Agent";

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

const sections: [string, () => JSX.Element][] = [
  ["general", GeneralSection],
  ["appearance", AppearanceSection],
  ["providers", ProvidersSection],
  ["models", ModelsSection],
  ["chat-defaults", ChatDefaultsSection],
  ["agent", AgentSection],
  ["connectors", ConnectorsSection],
  ["computer", ComputerSection],
  ["keyboard", KeyboardSection],
  ["usage", UsageSection],
  ["data", DataSection],
  ["about", AboutSection],
];

describe("settings sections render", () => {
  for (const [id, Comp] of sections) {
    it(id, () => {
      const html = renderToStaticMarkup(<Comp />);
      expect(html).toContain("st-section");
      expect(html.length).toBeGreaterThan(200);
    });
  }

  it("general carries the search anchors", () => {
    const html = renderToStaticMarkup(<GeneralSection />);
    for (const a of ["general-startup", "general-quickask", "general-utility", "general-dev"]) expect(html).toContain(`data-anchor="${a}"`);
  });

  it("connectors shows the example cards when empty", () => {
    const html = renderToStaticMarkup(<ConnectorsSection />);
    expect(html).toContain("Filesystem");
    expect(html).toContain("GitHub");
    expect(html).toContain("Browser");
  });
});

describe("registration", () => {
  it("registers 12 sections and the settings commands, and unregisters cleanly", () => {
    const off = registerSettings();
    try {
      expect(getSettingsSections().map((s) => s.id)).toEqual([
        "general", "appearance", "providers", "models", "chat-defaults", "agent", "connectors", "computer", "keyboard", "usage", "data", "about",
      ]);
      expect(getCommand("settings.open.providers")?.title).toBe("Settings: Providers");
      expect(getCommand("settings.open.remote")).toBeDefined();
      expect(getCommand("app.onboarding")).toBeDefined();
      expect(getCommand("usage.open")).toBeDefined();
    } finally {
      off();
    }
    expect(getSettingsSections()).toEqual([]);
    expect(getCommand("app.onboarding")).toBeUndefined();
  });

  it("settings page renders nav and a section skeleton", () => {
    const off = registerSettings();
    try {
      uiStore.set((s) => ({ ...s, page: { kind: "settings", section: "usage" } }));
      const html = renderToStaticMarkup(<SettingsPageImpl />);
      expect(html).toContain("Back to app");
      expect(html).toContain("Search settings");
      expect(html).toContain("Chat defaults");
      expect(html).toContain('aria-current="page"');
    } finally {
      off();
      uiStore.set((s) => ({ ...s, page: { kind: "app" } }));
    }
  });
});

describe("onboarding renders", () => {
  for (const step of [0, 1, 2, 3]) {
    it(`step ${step + 1}`, () => {
      uiStore.set((s) => ({ ...s, page: { kind: "onboarding", step } }));
      const html = renderToStaticMarkup(<OnboardingImpl />);
      expect(html).toContain("ob-page");
      expect(html).toContain(`Step ${step + 1} of 4`);
    });
  }
  it("step 2 shows the key field and storage note", () => {
    uiStore.set((s) => ({ ...s, page: { kind: "onboarding", step: 1 }, online: true }));
    const html = renderToStaticMarkup(<OnboardingImpl />);
    expect(html).toContain("Connect OpenRouter");
    expect(html).toContain("Stored in Windows Credential Manager");
  });
  it("step 2 offline shows the unreachable branch", () => {
    uiStore.set((s) => ({ ...s, page: { kind: "onboarding", step: 1 }, online: false }));
    const html = renderToStaticMarkup(<OnboardingImpl />);
    expect(html).toContain("Can&#x27;t reach OpenRouter");
    expect(html).toContain("Skip for now");
    uiStore.set((s) => ({ ...s, online: true, page: { kind: "app" } }));
  });
  it("getting started renders nothing before onboarding is done", () => {
    expect(renderToStaticMarkup(<GettingStartedImpl />)).toBe("");
  });
});

describe("small helpers", () => {
  it("moveItem", () => {
    expect(moveItem(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moveItem(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
    expect(moveItem(["a"], 3, 0)).toEqual(["a"]);
  });
  it("normalizePrefix", () => {
    expect(normalizePrefix("  npm   test ")).toBe("npm test");
  });
});
