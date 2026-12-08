// Lazy entry points: every pane and slot component loads in its own chunk (§0.1 rule 12). Slot components get their own
// Suspense boundary because Slot (P02) renders them without one.
import { lazy, Suspense } from "react";
import { Skeleton } from "../ui/Skeleton";

export const FilesPaneLazy = lazy(() => import("./FilesPane"));
export const ChangesPaneLazy = lazy(() => import("./ChangesPane"));
export const PlanPaneLazy = lazy(() => import("./PlanPane"));
export const TerminalPaneLazy = lazy(() => import("./TerminalPane"));

const FilePreviewLazy = lazy(() => import("./FilePreview"));
const WorkspaceSettingsLazy = lazy(() => import("./WorkspaceSettings"));

export function FilePreviewSlot(p: { root: string; path: string }): JSX.Element {
  return (
    <Suspense fallback={<Skeleton rows={6} />}>
      <FilePreviewLazy root={p.root} path={p.path} />
    </Suspense>
  );
}

export function WorkspaceSettingsSlot(p: { path: string; onClose: () => void }): JSX.Element {
  return (
    <Suspense fallback={null}>
      <WorkspaceSettingsLazy path={p.path} onClose={p.onClose} />
    </Suspense>
  );
}
