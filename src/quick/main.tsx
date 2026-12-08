/**
 * Quick-ask window entry (quick.html). Small separate bundle: tokens, base and P02 primitives, settings from
 * localStorage (P01 storage/settings.ts, which never touches IndexedDB), no src/state, no P10.
 */
import "../styles/tokens.css";
import "../styles/base.css";
import "../ui/ui.css";
import "./quick.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { loadSettings, SETTINGS_KEY_V2 } from "../storage/settings";
import { applyAppearance } from "../ui/appearance";
import { ErrorBoundary } from "../ui/ErrorBoundary";
import { QuickApp } from "./QuickApp";

const settings = loadSettings();
let unApply = applyAppearance(settings);

// the main window saves settings to the same localStorage origin: follow theme/accent changes live
window.addEventListener("storage", (e) => {
  if (e.key !== SETTINGS_KEY_V2) return;
  unApply();
  unApply = applyAppearance(loadSettings());
});

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <ErrorBoundary region="quick">
        <QuickApp sendOnEnter={settings.sendOnEnter} />
      </ErrorBoundary>
    </StrictMode>,
  );
}
