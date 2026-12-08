// P15 public surface (§4.7): registerTune() registers the Tune and Info inspector panes, the "tune-editor" slot and the
// commands pane.tune (Alt+5, /params), pane.info (Alt+7) and tune.previewRequest. Entry-reachable: it holds only
// metadata and lazy loaders; every component lives in a lazy chunk (§0.1 rule 12).
import { createElement, lazy, Suspense, type ComponentType } from "react";
import { convStore } from "../state/stores";
import { registerCommands } from "../ui/registry/commands";
import { openPane, registerPane } from "../ui/registry/panes";
import { registerSlot, type SlotProps } from "../ui/registry/slots";
import { previewNextRequest } from "./actions";
import { countChangedCached } from "./basic";
import { parseTuneSection, requestTuneFocus } from "./focus";

const TunePane = lazy(() => import("./TunePane"));
const InfoPane = lazy(() => import("./InfoPane"));
const LazyTuneEditor = lazy(() => import("./TuneEditor"));

/** Slot wrapper: the registry renders slots inside an ErrorBoundary but without Suspense. */
const TuneEditorSlot: ComponentType<SlotProps["tune-editor"]> = (props) =>
  createElement(Suspense, { fallback: null }, createElement(LazyTuneEditor, props));
TuneEditorSlot.displayName = "TuneEditorSlot";

/** Badge of the Tune tab: number of changed parameters of the conversation (null when none). */
export function tuneBadge(convId: string | null): number | null {
  if (!convId) return null;
  const n = countChangedCached(convStore.get().byId[convId]?.params);
  return n > 0 ? n : null;
}

export function registerTune(): () => void {
  const undo: (() => void)[] = [];
  undo.push(
    registerPane({
      id: "tune",
      title: "Tune",
      icon: "sliders",
      modes: ["chat", "workspace"],
      order: 50,
      component: TunePane,
      badge: tuneBadge,
      subscribe: (fn) => convStore.subscribe(fn),
    }),
    registerPane({
      id: "info",
      title: "Info",
      icon: "info",
      modes: ["chat", "workspace"],
      order: 70,
      orderByMode: { chat: 15, workspace: 70 },
      component: InfoPane,
    }),
    registerSlot("tune-editor", TuneEditorSlot),
    registerCommands([
      {
        id: "pane.tune",
        title: "Show Tune",
        section: "View",
        icon: "sliders",
        keywords: ["tune", "parameters", "params", "temperature", "max tokens", "reasoning", "thinking", "instructions", "system prompt", "providers", "routing"],
        keys: "Alt+5",
        slash: { name: "params", hint: "Open Tune: instructions and parameters", args: "[instructions|basics|providers|advanced|raw]" },
        run: (_ctx, arg) => {
          openPane("tune");
          const section = parseTuneSection(arg);
          if (section) requestTuneFocus(section);
        },
      },
      {
        id: "pane.info",
        title: "Show Info",
        section: "View",
        icon: "info",
        keywords: ["info", "model card", "stats", "cost", "tokens", "context", "usage", "compact"],
        keys: "Alt+7",
        run: () => openPane("info"),
      },
      {
        id: "tune.previewRequest",
        title: "Preview next request",
        section: "Developer",
        icon: "code",
        keywords: ["raw", "json", "request", "body", "debug", "wire"],
        when: (ctx) => !!ctx.activeConvId,
        run: (ctx) => previewNextRequest(ctx.activeConvId),
      },
    ]),
  );
  return () => {
    for (const u of undo.splice(0).reverse()) u();
  };
}

export { requestTuneFocus, parseTuneSection, type TuneSection } from "./focus";
