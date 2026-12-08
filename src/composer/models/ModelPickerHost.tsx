// Renders the full model picker for uiStore.overlay kind "model-picker" (§4.7). The picker itself is a lazy chunk.
import { lazy, Suspense } from "react";
import { shallowEqual } from "../../state/createStore";
import { useUi } from "../../state/hooks";
import type { Overlay } from "../../state/stores";
import { ErrorBoundary } from "../../ui/ErrorBoundary";

export type ModelPickerOverlay = Extract<Overlay, { kind: "model-picker" }>;

const ModelPicker = lazy(() => import("./ModelPicker"));

export function ModelPickerHost(): JSX.Element {
  const overlay = useUi((s) => (s.overlay?.kind === "model-picker" ? s.overlay : null), shallowEqual);
  if (!overlay) return <></>;
  return (
    <ErrorBoundary region="overlay:model-picker">
      <Suspense fallback={null}>
        <ModelPicker overlay={overlay} />
      </Suspense>
    </ErrorBoundary>
  );
}
