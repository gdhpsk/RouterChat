// Long-lived shell side effects, started once by AppLayout: folder/git refresh on load and window focus, recent list,
// sidebar re-order triggers, inspector auto-switch to Changes (§2.1), Artifacts auto-open (§2.1), budget spend.
import { useEffect } from "react";
import type { EngineEvent } from "../core/engine";
import { engine, hasEngine } from "../core/engine";
import { artifactStore, convStore, settingsStore, uiStore } from "../state/stores";
import { getMessage, takeInterruptedCommands } from "../state/actions";
import { openArtifact, setInspector } from "../state/ui";
import { getPanes } from "../ui/registry/panes";
import { checkFolders, loadShellPrefs, refreshAllGit, refreshGit, refreshSpend, startPrefsPersistence } from "./services";
import { bumpOrder, patchShell, pushRecent } from "./store";

/** conversations whose first file change already switched the inspector to Changes (once per conversation) */
const changesSwitched = new Set<string>();
/** first file change happened while the conversation was not active: switch when it is opened */
const changesPending = new Set<string>();

function switchToChanges(convId: string): void {
  changesSwitched.add(convId);
  changesPending.delete(convId);
  if (!getPanes("workspace").some((p) => p.id === "changes")) return;
  if (uiStore.get().inspector.tab.workspace === "changes") return;
  setInspector("workspace", { tab: "changes" });
}

function onFilesChanged(e: Extract<EngineEvent, { type: "files:changed" }>): void {
  void refreshGit(e.root, true);
  const c = convStore.get().byId[e.convId];
  if (!c || c.mode !== "workspace" || changesSwitched.has(e.convId)) return;
  if (uiStore.get().activeId === e.convId) switchToChanges(e.convId);
  else changesPending.add(e.convId);
}

let spendTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleSpend(): void {
  if (spendTimer) clearTimeout(spendTimer);
  spendTimer = setTimeout(() => void refreshSpend(), 1500);
}

function attachEngine(): () => void {
  return engine().on((e) => {
    if (e.type === "files:changed") onFilesChanged(e);
    else if (e.type === "turn:end") {
      scheduleSpend();
      const c = convStore.get().byId[e.convId];
      if (c?.workspace) void refreshGit(c.workspace);
    }
  });
}

/** Artifacts auto-open (Chat mode): a turn's first artifact opens the Artifacts pane when settings.artifactsAutoOpen */
function watchArtifacts(): () => void {
  const known = new Set(Object.keys(artifactStore.get().byId));
  const turnsOpened = new Set<string>();
  let prev = artifactStore.get().byId;
  return artifactStore.subscribe(() => {
    const byId = artifactStore.get().byId;
    if (byId === prev) return;
    prev = byId;
    for (const id in byId) {
      if (known.has(id)) continue;
      known.add(id);
      const a = byId[id];
      if (!settingsStore.get().artifactsAutoOpen) continue;
      const ui = uiStore.get();
      const conv = convStore.get().byId[a.convId];
      if (!conv || conv.mode !== "chat" || ui.activeId !== a.convId || ui.view !== "chat" || ui.page.kind !== "app") continue;
      if (!getPanes("chat").some((p) => p.id === "artifacts")) continue;
      const msgId = a.versions[0]?.msgId;
      const turn = (msgId && getMessage(a.convId, msgId)?.turnId) || msgId || a.id;
      if (turnsOpened.has(turn)) continue;
      turnsOpened.add(turn);
      openArtifact(a.id);
    }
  });
}

export function useShellEffects(): void {
  useEffect(() => {
    const cleanups: (() => void)[] = [];
    const interrupted = takeInterruptedCommands();
    if (interrupted.length) patchShell({ interrupted });
    void loadShellPrefs().then(() => {
      const a = uiStore.get().activeId;
      if (a) pushRecent(a);
    });
    cleanups.push(startPrefsPersistence());
    void checkFolders().then(() => refreshAllGit());
    void refreshSpend();
    bumpOrder(true);

    // window focus: re-order trigger, folder existence and git refresh
    const onFocus = () => {
      bumpOrder(false);
      void checkFolders();
      const c = convStore.get().byId[uiStore.get().activeId ?? ""];
      if (c?.workspace) void refreshGit(c.workspace, true);
    };
    window.addEventListener("focus", onFocus);
    cleanups.push(() => window.removeEventListener("focus", onFocus));

    // active conversation / view changes
    let prevActive = uiStore.get().activeId;
    let prevView = uiStore.get().view;
    cleanups.push(
      uiStore.subscribe(() => {
        const ui = uiStore.get();
        if (ui.view !== prevView) {
          prevView = ui.view;
          bumpOrder(true);
        }
        if (ui.activeId !== prevActive) {
          prevActive = ui.activeId;
          if (!ui.activeId) return;
          pushRecent(ui.activeId);
          bumpOrder(false);
          const c = convStore.get().byId[ui.activeId];
          if (c?.workspace) {
            void checkFolders([c.workspace]);
            void refreshGit(c.workspace);
          }
          if (changesPending.has(ui.activeId)) switchToChanges(ui.activeId);
        }
      }),
    );

    // budget settings change → recompute spend
    let prevBudget = settingsStore.get().budget;
    cleanups.push(
      settingsStore.subscribe(() => {
        const b = settingsStore.get().budget;
        if (b !== prevBudget) {
          prevBudget = b;
          scheduleSpend();
        }
      }),
    );

    cleanups.push(watchArtifacts());

    // warm the lazy chunks that should open instantly (palette on Ctrl+K)
    const idle = (cb: () => void): (() => void) => {
      const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number; cancelIdleCallback?: (h: number) => void };
      if (w.requestIdleCallback) {
        const h = w.requestIdleCallback(cb, { timeout: 4000 });
        return () => w.cancelIdleCallback?.(h);
      }
      const t = setTimeout(cb, 1500);
      return () => clearTimeout(t);
    };
    cleanups.push(idle(() => void import("./CommandPalette").catch(() => {})));

    // engine events (the engine is normally set before the layout mounts; wait briefly otherwise)
    let detach: (() => void) | null = null;
    let tries = 0;
    const tryAttach = () => {
      if (detach) return true;
      if (!hasEngine()) return false;
      detach = attachEngine();
      return true;
    };
    if (!tryAttach()) {
      const t = setInterval(() => {
        if (tryAttach() || ++tries > 60) clearInterval(t);
      }, 500);
      cleanups.push(() => clearInterval(t));
    }
    cleanups.push(() => detach?.());

    return () => {
      for (const c of cleanups.reverse()) c();
    };
  }, []);
}
