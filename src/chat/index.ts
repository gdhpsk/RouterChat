// P10 public surface (§4.7): ChatView and registerChat (artifacts pane, artifact-card slot, commands,
// artifact detection, the "Apply to file" overlay and the dev perf tools).
import { createElement, lazy, Suspense } from "react";
import { artifactStore } from "../state/stores";
import { registerOverlay, registerPane, registerSlot } from "../ui";
import { ArtifactCard } from "./artifacts/ArtifactCard";
import { artifactCount } from "./artifacts/list";
import { startArtifactSync } from "./artifacts/sync";
import { registerChatCommands } from "./commands";
import { loadMessageList } from "./ChatView";

export { ChatView } from "./ChatView";

const ArtifactsPane = lazy(() => import("./artifacts/ArtifactsPane"));
const ApplyFileDialogLazy = lazy(() => import("./markdown/ApplyFileDialog").then((m) => ({ default: m.ApplyFileDialog })));

function ApplyFileOverlay(p: { props?: Record<string, unknown>; onClose: () => void }): JSX.Element {
  return createElement(Suspense, { fallback: null }, createElement(ApplyFileDialogLazy, p));
}

/** Registers the artifacts pane, the artifact-card slot, P10 commands, artifact detection and dev tools. Returns an unregister function. */
export function registerChat(): () => void {
  const offs: (() => void)[] = [];
  offs.push(
    registerPane({
      id: "artifacts",
      title: "Artifacts",
      icon: "artifact",
      modes: ["chat", "workspace"],
      order: 60,
      wide: true,
      component: ArtifactsPane,
      badge: (convId) => artifactCount(convId),
      subscribe: artifactStore.subscribe,
    }),
  );
  offs.push(registerSlot("artifact-card", ArtifactCard));
  offs.push(registerOverlay("chat-apply-file", ApplyFileOverlay));
  offs.push(registerChatCommands());
  offs.push(startArtifactSync());
  // load the message-list chunk right away (parallel to bootstrap), then warm the common grammars at idle
  void loadMessageList().then(() => import("./markdown/highlight").then((m) => m.preloadCommonGrammars()));
  return () => {
    for (const off of offs.reverse()) off();
  };
}
