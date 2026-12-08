// Application entry point (SPEC §5 P99).
import "./styles/tokens.css";
import "./styles/base.css";
import "./ui/ui.css";
import "./app.css";

import { lazy, StrictMode, Suspense, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { loadSettings } from "./storage/settings";
import { applyAppearance } from "./ui/appearance";

type BootProgress = { done: number; total: number };

const App = lazy(() => import("./App").then((m) => ({ default: m.App })));
const Recovery = lazy(() => import("./Recovery").then((m) => ({ default: m.Recovery })));
const MigrationProgress = lazy(() => import("./Recovery").then((m) => ({ default: m.MigrationProgress })));

// Apply theme, accent, density, motion and fonts synchronously before first render.
applyAppearance(loadSettings());

function BootSkeleton(): JSX.Element {
  return (
    <div className="rc-skel" aria-hidden="true">
      <div className="rc-skel-bar" />
      <div className="rc-skel-body">
        <div className="rc-skel-side">
          <div className="rc-skel-pill" />
          <div className="rc-skel-pill" style={{ width: "72%" }} />
          <div className="rc-skel-pill" style={{ width: "58%" }} />
        </div>
        <div className="rc-skel-main" />
      </div>
    </div>
  );
}

function BootRoot(): JSX.Element {
  const [phase, setPhase] = useState<"booting" | "ready" | "error">("booting");
  const [progress, setProgress] = useState<BootProgress | null>(null);
  const [showProgress, setShowProgress] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setPhase("booting");
    setError(null);
    setProgress(null);
    setShowProgress(false);
    const timer = window.setTimeout(() => {
      if (alive) setShowProgress(true);
    }, 300);

    // Preload App chunk in parallel with bootstrap so mount is instant once IndexedDB opens.
    const appPreload = import("./App");
    import("./bootstrap")
      .then((m) =>
        m.bootstrapApp((p) => {
          if (alive) setProgress(p);
        }),
      )
      .then(() => appPreload)
      .then(
        () => {
          window.clearTimeout(timer);
          if (alive) setPhase("ready");
        },
        (e: unknown) => {
          window.clearTimeout(timer);
          if (alive) {
            setError(e);
            setPhase("error");
          }
        },
      );

    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [attempt]);

  if (phase === "ready") {
    return (
      <Suspense fallback={<BootSkeleton />}>
        <App />
      </Suspense>
    );
  }
  if (phase === "error") {
    return (
      <Suspense fallback={<BootSkeleton />}>
        <Recovery error={error} onRetry={() => setAttempt((n) => n + 1)} />
      </Suspense>
    );
  }
  if (showProgress && progress && progress.total > 0) {
    return (
      <Suspense fallback={<BootSkeleton />}>
        <MigrationProgress done={progress.done} total={progress.total} />
      </Suspense>
    );
  }
  return <BootSkeleton />;
}

const rootEl = document.getElementById("root")!;
const root = createRoot(rootEl);

if (import.meta.env.DEV && new URLSearchParams(window.location.search).get("gallery") === "1") {
  const Gallery = lazy(() => import("./ui/Gallery"));
  root.render(
    <StrictMode>
      <Suspense fallback={null}>
        <Gallery />
      </Suspense>
    </StrictMode>,
  );
} else {
  root.render(
    <StrictMode>
      <BootRoot />
    </StrictMode>,
  );
}
