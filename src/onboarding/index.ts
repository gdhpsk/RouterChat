// P12 onboarding surface (§4.7): Onboarding page and the Getting started checklist, both lazy chunks.
import { createElement, lazy, Suspense } from "react";

const LazyOnboarding = lazy(() => import("./Onboarding").then((m) => ({ default: m.OnboardingImpl })));
const LazyGettingStarted = lazy(() => import("./GettingStarted").then((m) => ({ default: m.GettingStartedImpl })));

/** First-run flow (§2.14) for `uiStore.page.kind === "onboarding"`. */
export function Onboarding(): JSX.Element {
  return createElement(Suspense, { fallback: null }, createElement(LazyOnboarding));
}

/** Sidebar-footer checklist (§2.14); renders nothing when dismissed, complete, older than 7 days or before onboarding. */
export function GettingStarted(): JSX.Element {
  return createElement(Suspense, { fallback: null }, createElement(LazyGettingStarted));
}

export { QUICK_ASK_DEFAULT } from "./logic";
