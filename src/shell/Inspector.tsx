// Right inspector frame (§2.1, §2.7): registered panes per mode, per-mode open/tab state, resizer (320–560 or up to
// 60 % for wide panes), Fullscreen for wide panes, overlay behaviour below 1280 px, one ErrorBoundary per pane.
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useUi } from "../state/hooks";
import { setInspector } from "../state/ui";
import { ErrorBoundary, IconButton, Resizer, Skeleton, Tabs, type TabItem } from "../ui";
import { effectiveKeys } from "../ui/registry/keymap";
import { getCommand } from "../ui/registry/commands";
import { usePanes, type PaneDef } from "../ui/registry/panes";
import { clamp, CONTENT_MIN, dockedBounds, inspectorBounds, paneShortcut, selectedPane, TABS_COLLAPSE_AT, type Breakpoint } from "./model/inspector";
import { useWindowWidth } from "./hooks";

function usePaneBadges(panes: readonly PaneDef[], convId: string | null): Record<string, string | number> {
  const cache = useRef<Record<string, string | number>>({});
  const subscribe = useCallback(
    (fn: () => void) => {
      const uns: (() => void)[] = [];
      for (const p of panes) {
        if (p.subscribe) uns.push(p.subscribe(fn));
      }
      return () => {
        for (const u of uns) u();
      };
    },
    [panes],
  );
  const getSnapshot = useCallback(() => {
    const next: Record<string, string | number> = {};
    for (const p of panes) {
      const v = p.badge ? p.badge(convId) : null;
      if (v !== null && v !== undefined && v !== "" && v !== 0) next[p.id] = v;
    }
    const prev = cache.current;
    const prevKeys = Object.keys(prev);
    const nextKeys = Object.keys(next);
    if (prevKeys.length === nextKeys.length && nextKeys.every((k) => prev[k] === next[k])) return prev;
    cache.current = next;
    return next;
  }, [panes, convId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

const shortcutOf = (id: string) => paneShortcut(id, (cmd) => (getCommand(cmd) ? effectiveKeys(cmd) : null));

export function Inspector({ bp }: { bp: Breakpoint }) {
  const view = useUi((s) => s.view);
  const open = useUi((s) => s.inspector.open[s.view]);
  const remembered = useUi((s) => s.inspector.tab[s.view]);
  const width = useUi((s) => s.inspector.width);
  const fullscreen = useUi((s) => s.inspector.fullscreen);
  const activeId = useUi((s) => s.activeId);
  const panes = usePanes(view);
  const badges = usePaneBadges(panes, activeId);
  const winW = useWindowWidth();
  const sel = selectedPane(panes, remembered);
  const selDef = panes.find((p) => p.id === sel);
  const wide = !!selDef?.wide;
  const sidebarW = useUi((s) => (s.sidebar.open ? s.sidebar.width : 0));
  // docked: the reading column never goes below --content-min (520 px); panels yield first (§2.1)
  const bounds = dockedBounds(inspectorBounds(winW, wide), bp === "wide" ? winW - sidebarW - CONTENT_MIN : Infinity);
  const [w, setW] = useState(width);
  useEffect(() => setW(width), [width]);
  const [mounted, setMounted] = useState<Record<string, true>>({});
  useEffect(() => {
    if (!open || !sel) return;
    const k = `${view}:${sel}`;
    setMounted((m) => (m[k] ? m : { ...m, [k]: true }));
  }, [open, sel, view]);

  const items = useMemo<TabItem[]>(
    () => panes.map((p) => ({ id: p.id, label: p.title, icon: p.icon, badge: badges[p.id] })),
    [panes, badges],
  );

  if (!panes.length || !sel) return null;
  const anyMounted = panes.some((p) => mounted[`${view}:${p.id}`]);
  if (!open && !anyMounted) return null;
  const overlay = bp !== "wide";
  const isFull = open && fullscreen && wide;
  const cls = ["sh-inspector", overlay ? "is-overlay" : "", bp === "narrow" ? "is-narrow" : "", isFull ? "is-full" : ""].filter(Boolean).join(" ");
  const shown = clamp(w, bounds.min, bounds.max);
  return (
    <>
      {overlay && open && !isFull && <div className="sh-scrim" aria-hidden="true" onClick={() => setInspector(view, { open: false, fullscreen: false })} />}
      <aside className={cls} hidden={!open} style={isFull ? undefined : { width: shown }} aria-label="Inspector">
        {!overlay && !isFull && (
          <Resizer side="right" value={shown} min={bounds.min} max={bounds.max} onChange={setW} onCommit={(px) => setInspector(view, { width: px })} ariaLabel="Resize inspector" />
        )}
        <div className="sh-insp-head">
          <div className="sh-insp-tabs" title={selDef ? `${selDef.title}${shortcutOf(selDef.id) ? ` (${shortcutOf(selDef.id)})` : ""}` : undefined}>
            <Tabs
              items={items}
              value={sel}
              onChange={(id) => {
                const nextWide = !!panes.find((p) => p.id === id)?.wide;
                setInspector(view, fullscreen && !nextWide ? { tab: id, fullscreen: false } : { tab: id });
              }}
              size="sm"
              collapseAt={TABS_COLLAPSE_AT}
              overflowMenu
              ariaLabel="Inspector panes"
            />
          </div>
          {wide && (
            <IconButton
              icon={isFull ? "restore" : "fullscreen"}
              label={isFull ? "Exit fullscreen (Esc)" : "Fullscreen"}
              size="sm"
              active={isFull}
              tooltipSide="bottom"
              onClick={() => setInspector(view, { fullscreen: !isFull })}
            />
          )}
          <IconButton icon="x" label="Close inspector" size="sm" kbd={effectiveKeys("app.toggleInspector")[0]} tooltipSide="bottom" onClick={() => setInspector(view, { open: false, fullscreen: false })} />
        </div>
        <div className="sh-insp-body">
          {panes
            .filter((p) => mounted[`${view}:${p.id}`] || (open && p.id === sel))
            .map((p) => {
              const C = p.component;
              return (
                <div key={`${view}:${p.id}`} className="sh-pane" role="tabpanel" aria-label={p.title} hidden={p.id !== sel}>
                  <ErrorBoundary region={`pane:${p.id}`}>
                    <Suspense fallback={<Skeleton rows={4} />}>
                      <C convId={activeId} active={open && p.id === sel} />
                    </Suspense>
                  </ErrorBoundary>
                </div>
              );
            })}
        </div>
      </aside>
    </>
  );
}
